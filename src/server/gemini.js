const model = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const fallbackModel = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.5-flash-lite';
const batchChunkSize = Math.max(1, Math.min(20, Number(process.env.GEMINI_BATCH_CHUNK_SIZE || 8)));
const batchConcurrency = Math.max(1, Math.min(4, Number(process.env.GEMINI_BATCH_CONCURRENCY || 3)));

let cachedGenAIModule = null;
let cachedClient = null;
let cachedClientKey = '';

function configured() {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

async function getClient() {
  const apiKey = process.env.GEMINI_API_KEY?.trim() || '';
  if (cachedClient && cachedClientKey === apiKey) return cachedClient;
  if (!cachedGenAIModule) cachedGenAIModule = await import('@google/genai');
  const { GoogleGenAI } = cachedGenAIModule;
  cachedClient = new GoogleGenAI({ apiKey });
  cachedClientKey = apiKey;
  return cachedClient;
}

function hasVietnameseDiacritics(value) {
  if (typeof value !== 'string') return false;
  const marks = value.normalize('NFD').match(/[\u0300-\u036f]/g) || [];
  return marks.length >= 2;
}

function outputHasVietnameseDiacritics(value) {
  return hasVietnameseDiacritics(value);
}

function createDiacriticsError() {
  const error = new Error('Gemini vẫn trả nội dung không đủ dấu tiếng Việt sau khi thử sửa; bản nháp chưa được lưu. Hãy thử lại hoặc tự nhập nội dung có dấu.');
  error.code = 'invalid_ai_response';
  return error;
}

async function ensureVietnameseDiacritics(client, output, schema, maxOutputTokens, isValid) {
  if (isValid(output)) return { output, usedModel: null };
  const input = `Hãy biên tập lại JSON sau thành tiếng Việt chuẩn có đầy đủ dấu Unicode. Tuyệt đối không phiên âm tiếng Việt bằng chữ Latin không dấu. Ví dụ, viết “Chào quý phụ huynh” thay vì “Chao quy phu huynh”. Giữ nguyên cấu trúc, mã tham chiếu và ý nghĩa; không thêm dữ kiện hoặc suy luận mới. Chỉ sửa chính tả/dấu tiếng Việt rồi trả JSON đúng schema.\n\nJSON cần sửa:\n${JSON.stringify(output)}`;
  const corrected = await createInteractionWithFallback(client, input, schema, maxOutputTokens);
  if (corrected.response.status === 'incomplete') throw createDiacriticsError();
  let parsed;
  try { parsed = JSON.parse(corrected.response.output_text || 'null'); }
  catch { throw createDiacriticsError(); }
  if (!isValid(parsed)) throw createDiacriticsError();
  return { output: parsed, usedModel: corrected.usedModel };
}

function commentHasVietnameseDiacritics(comment) {
  return Boolean(comment && ['strengths', 'improvements', 'advice'].every(key => outputHasVietnameseDiacritics(comment[key])));
}

async function ensureBatchVietnameseDiacritics(client, comments, classMessageText) {
  const badComments = comments.filter(comment => !commentHasVietnameseDiacritics(comment));
  const badClassMessage = typeof classMessageText === 'string' && !outputHasVietnameseDiacritics(classMessageText);
  if (!badComments.length && !badClassMessage) {
    return { comments, classMessageText, usedModel: null };
  }
  const repairPayload = {};
  const properties = {};
  const required = [];
  if (badClassMessage) {
    repairPayload.class_message = classMessageText;
    properties.class_message = { type: 'string' };
    required.push('class_message');
  }
  if (badComments.length) {
    repairPayload.comments = badComments;
    properties.comments = {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          student_ref: { type: 'string' },
          strengths: { type: 'string' },
          improvements: { type: 'string' },
          advice: { type: 'string' },
        },
        required: ['student_ref', 'strengths', 'improvements', 'advice'],
      },
    };
    required.push('comments');
  }
  const repairSchema = { type: 'object', properties, required };
  const maxTokens = Math.min(6000, Math.max(500, badComments.length * 360 + (badClassMessage ? 300 : 0)));
  const corrected = await ensureVietnameseDiacritics(client, repairPayload, repairSchema, maxTokens, value => {
    if (!value) return false;
    if (badClassMessage && !outputHasVietnameseDiacritics(value.class_message)) return false;
    if (badComments.length) {
      if (!Array.isArray(value.comments) || value.comments.length !== badComments.length) return false;
      if (!value.comments.every(commentHasVietnameseDiacritics)) return false;
    }
    return true;
  });
  let mergedComments = comments;
  if (badComments.length) {
    const repairedByRef = new Map(corrected.output.comments.map(item => [item.student_ref, item]));
    if (badComments.some(item => !repairedByRef.has(item.student_ref))) throw createDiacriticsError();
    mergedComments = comments.map(item => repairedByRef.get(item.student_ref) || item);
  }
  const nextClassMessage = badClassMessage ? corrected.output.class_message : classMessageText;
  return { comments: mergedComments, classMessageText: nextClassMessage, usedModel: corrected.usedModel };
}

async function runWithConcurrency(tasks, limit) {
  const results = new Array(tasks.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (nextIndex < tasks.length) {
      const current = nextIndex++;
      results[current] = await tasks[current]();
    }
  });
  await Promise.all(workers);
  return results;
}

async function createFeedbackDraft(context) {
  if (!configured()) {
    const error = new Error('Gemini API key chưa được cấu hình cho backend.');
    error.code = 'gemini_not_configured';
    throw error;
  }

  const client = await getClient();
  const input = `Bạn là trợ lý soạn nhận xét giáo dục bằng tiếng Việt, ngắn gọn và tôn trọng phụ huynh.

Quy tắc bắt buộc:
- Toàn bộ nội dung phải là tiếng Việt chuẩn với dấu Unicode đầy đủ. Không được viết kiểu Telex, phiên âm tiếng Việt không dấu hoặc bỏ dấu trong bất kỳ trường nào.
- Chỉ dùng dữ kiện trong phần CĂN CỨ bên dưới. Không tự thêm điểm, hành vi, kết quả, tiến bộ hoặc nội dung đã học.
- Đặc điểm được giảng viên chọn là căn cứ đã xác nhận cho nhận xét này. Dùng chúng phù hợp ở mục điểm mạnh hoặc cần cải thiện; không viết rằng chúng vừa xảy ra trong buổi này nếu quan sát không nói vậy.
- Ưu tiên quan sát của buổi hiện tại. Không biến quan sát cũ thành hành vi hiện tại; bỏ qua quan sát cũ nếu không cần thiết.
- Nhận xét đã lưu ở các buổi trước chỉ để hiểu nội dung đã trao đổi và tránh lặp câu chữ. Không coi chúng là bằng chứng hiện tại; chỉ nêu tiến bộ/thay đổi khi quan sát hoặc điểm của buổi này chứng minh được. Tránh dùng lại nguyên cấu trúc/câu chữ của nhận xét trước.
- Không nêu ngày tháng cụ thể trong nhận xét.
- Nội dung giáo trình là chủ đề của chính buổi đang nhận xét, không phải bằng chứng học viên đã học/đạt. Khi liên hệ tự nhiên với căn cứ riêng của học viên, dùng tên/chủ đề cụ thể trong lesson.topics thay vì nói chung “bài học hôm nay”; không cố đưa chủ đề vào mọi mục. Mục advice cần có gợi ý luyện tập cụ thể, ưu tiên gắn với một hoạt động/khái niệm của buổi nếu điều đó phù hợp. Nếu chưa có bằng chứng học viên đã làm hoạt động, diễn đạt dưới dạng hướng dẫn (“Khi thực hành ..., con hãy thử ...”), tuyệt đối không khẳng định đã làm/đã nắm.
- Chỉ dùng lesson.homework như bài tập hiện tại; không biến workshop/nội dung buổi này thành việc “các buổi tới”. Không nhắc buổi sau, dự định học sau hoặc ngày cụ thể.
- Không chỉ liệt kê lại các đặc điểm đã tick. Hãy tổng hợp chúng với quan sát hiện tại thành nhận xét riêng cho học viên; ưu tiên hành vi cụ thể thay vì lời khen/chê chung.
- Viết như một giảng viên đang chia sẻ ngắn gọn với phụ huynh: câu văn tự nhiên, ấm áp và trực tiếp. Tránh giọng báo cáo, câu khuôn như “Em vẫn còn điểm cần cải thiện là...” hoặc “Trong quá trình...”; không mở mọi mục bằng cùng một cấu trúc.
- Không lặp tên học viên ở đầu câu nếu đại từ “con/em” đã rõ; không nhắc lại nguyên nhãn của đặc điểm đã chọn. Chuyển căn cứ thành hành vi, tình huống hoặc gợi ý cụ thể, dùng câu ngắn vừa phải và nối ý mượt.
- Không ép cả ba mục theo một mẫu câu hay nhồi tên chủ đề vào câu. Chỉ liên hệ chủ đề khi phù hợp tự nhiên với căn cứ; nếu sự liên hệ nghe gượng, diễn đạt trọng tâm bằng quan sát và lời khuyên có căn cứ.
- Tránh các cụm rập khuôn “Con rất...”, “Tuy nhiên...”, “vẫn còn tình trạng...”, “Điểm cần lưu ý là...”, “cần tiếp tục rèn...”. Không viết một câu khen/chê chung chung chỉ bằng cách ghép tên một hoặc nhiều đặc điểm; nếu căn cứ chỉ là đặc điểm đã tick, diễn đạt nhẹ nhàng rằng đây là điều đang được ghi nhận, không thêm tình huống cụ thể chưa có.
- Mỗi trường nên như một lời nhắn ngắn trọn ý, không cần câu mở đầu khuôn mẫu hay câu kết sáo rỗng. Nếu dữ liệu ít, viết ngắn và chân thật thay vì làm câu văn dài hơn bằng lời khen hoặc lời khuyên chung chung.
- Nếu đã có đặc điểm được chọn hoặc quan sát cụ thể, hãy nhận xét trực tiếp từ căn cứ đó, không viết câu chung chung yêu cầu giảng viên bổ sung. Nếu giáo trình trống hoặc không liên quan đến dữ kiện về học viên, không cố gán kết quả học tập cho chủ đề.
- Mỗi mục strengths, improvements, advice tối đa hai câu ngắn. Lời khuyên cần cụ thể, phù hợp với dữ kiện; ưu tiên hướng dẫn học viên hoặc giảng viên, chỉ nhắc gia đình khi thực sự phù hợp.
- Không đưa chẩn đoán hoặc nhãn y tế/tâm lý.
- Trả về đúng JSON theo lược đồ: strengths, improvements, advice. Mỗi trường là một đoạn văn tiếng Việt.

CĂN CỨ (dữ liệu đã được giảng viên xem trước):
${JSON.stringify(context)}`;

  const schema = {
    type: 'object',
    properties: {
      strengths: { type: 'string' },
      improvements: { type: 'string' },
      advice: { type: 'string' },
    },
    required: ['strengths', 'improvements', 'advice'],
  };
  let { response, usedModel } = await createInteractionWithFallback(client, input, schema, 900);

  if (response.status === 'incomplete') {
    const error = new Error('Gemini đã dừng trước khi hoàn tất bản nháp. Hãy thử lại; nếu lặp lại, cần tăng giới hạn phản hồi.');
    error.code = 'ai_response_incomplete';
    throw error;
  }

  let result;
  try {
    result = JSON.parse(response.output_text || 'null');
  } catch {
    const error = new Error('Gemini trả về bản nháp chưa hoàn chỉnh hoặc sai định dạng. Hãy thử lại.');
    error.code = 'invalid_ai_response';
    throw error;
  }
  if (!result || ['strengths', 'improvements', 'advice'].some(key => typeof result[key] !== 'string' || !result[key].trim())) {
    const error = new Error('Gemini không trả về đủ ba phần nhận xét.');
    error.code = 'invalid_ai_response';
    throw error;
  }
  const corrected = await ensureVietnameseDiacritics(client, result, schema, 900,
    value => value && ['strengths', 'improvements', 'advice'].every(key => outputHasVietnameseDiacritics(value[key])));
  result = corrected.output;
  if (corrected.usedModel) usedModel = corrected.usedModel;
  return { result, model: usedModel };
}

async function createInteractionWithFallback(client, input, schema, maxOutputTokens) {
  const models = [...new Set([model, fallbackModel].filter(Boolean))];
  let lastError;
  for (const candidate of models) {
    try {
      const response = await client.interactions.create({
        model: candidate,
        store: false,
        input,
        generation_config: { max_output_tokens: maxOutputTokens, thinking_level: 'low' },
        response_format: { type: 'text', mime_type: 'application/json', schema },
      }, { timeout: 60000 });
      return { response, usedModel: candidate };
    } catch (error) {
      lastError = error;
      const status = Number(error?.status || error?.statusCode || error?.response?.status || error?.error?.code || 0);
      const providerCode = String(error?.error?.status || error?.code || '').toUpperCase();
      const isTimeoutOrTransient = ['AbortError', 'APIConnectionTimeoutError'].includes(error?.name) ||
        ['ETIMEDOUT', 'TIMEOUT', 'ECONNRESET'].includes(providerCode);
      const canRetryWithFallback = status === 404 || status === 429 || (status >= 500 && status <= 599) ||
        isTimeoutOrTransient ||
        ['NOT_FOUND', 'RESOURCE_EXHAUSTED', 'UNAVAILABLE', 'INTERNAL', 'DEADLINE_EXCEEDED'].includes(providerCode);
      if (!canRetryWithFallback || candidate === models.at(-1)) throw error;
    }
  }
  throw lastError || new Error('Không gọi được Gemini.');
}

function buildBatchPrompt(chunkItems, classContext, includeClassMessage) {
  const compactItems = chunkItems.map(item => {
    if (!item?.context || typeof item.context !== 'object') return item;
    const { lesson: _omitSharedLesson, ...studentContext } = item.context;
    return { student_ref: item.student_ref, context: studentContext };
  });
  const taskHeader = includeClassMessage
    ? 'Bạn là trợ lý soạn nhận xét giáo dục bằng tiếng Việt. Tạo nhận xét RIÊNG cho từng mã học viên bên dưới và một thông báo CHUNG dành cho phụ huynh của cả lớp.'
    : 'Bạn là trợ lý soạn nhận xét giáo dục bằng tiếng Việt. Tạo nhận xét RIÊNG cho từng mã học viên bên dưới.';
  const classMsgRules = includeClassMessage
    ? `\n- class_message là phần nội dung ở giữa của tin nhắn nhóm Zalo; ứng dụng sẽ tự thêm lời chào, số buổi/mã lớp và lời cảm ơn. Chỉ viết 1–3 câu nội dung, không thêm lời chào, câu mở đầu về buổi/lớp, hay lời cảm ơn. Vì phần này nối ngay sau dấu phẩy, hãy bắt đầu bằng chữ thường (trừ danh từ riêng).
- Viết tự nhiên, thân thiện, phù hợp phụ huynh. Dùng chủ đề/hoạt động từ class_context.lesson; có thể tham khảo dữ liệu học viên để chọn nét chung về nội dung học tập nếu nhiều căn cứ cùng xác nhận. Chỉ diễn đạt khái quát cho buổi/lớp; tuyệt đối không nêu tên, mã học viên, điểm, đặc điểm cá nhân, nhận xét riêng hoặc phê bình bất kỳ em nào. Không dùng một ghi nhận riêng lẻ để kết luận cho cả lớp; không khẳng định cả lớp tập trung, hoàn thành hay đạt kết quả nếu không có căn cứ chung đã xác minh. Không dùng các cách chào như “Chào các gia đình”, không khen/chê chung chung, không giao bài hoặc tự đặt yêu cầu.
- Nếu thiếu nội dung giáo trình, chỉ viết: “Nội dung buổi học sẽ được cập nhật sau.” Không tự bịa chủ đề hay hoạt động.`
    : '';
  const schemaClosing = includeClassMessage
    ? 'Trả JSON đúng schema. Phải có đúng một phần tử cho mỗi student_ref, giữ nguyên mã và không thêm mã khác; kể cả khi không có học viên đủ căn cứ, vẫn trả class_message.'
    : 'Trả JSON đúng schema. Phải có đúng một phần tử cho mỗi student_ref, giữ nguyên mã và không thêm mã khác.';

  return `${taskHeader}

Quy tắc:
- Tất cả các trường văn bản phải viết tiếng Việt chuẩn có dấu Unicode đầy đủ. Không phiên âm tiếng Việt bằng chữ Latin không dấu${includeClassMessage ? ', kể cả trong class_message' : ''}.
- Chỉ dùng căn cứ nằm trong đúng mục của từng học viên. Tên và danh tính đã được loại bỏ. Giáo trình buổi hiện tại dùng chung nằm trong class_context.lesson.
- Giáo trình là nội dung của buổi hiện tại. Khi phù hợp tự nhiên, gắn nhận xét với lesson.topics cụ thể và căn cứ riêng của học viên; không ép chủ đề vào mọi mục. Mục advice cần đưa ra một cách luyện tập có thể thực hiện, có thể gắn với hoạt động của buổi nếu có liên quan.
- Nếu lesson.topics trống thì không tự tạo chủ đề; khi đó chỉ dùng quan sát/điểm/đặc điểm của học viên và nói rõ lời khuyên thực hành chung, không bịa nội dung bài.
- Không suy diễn rằng học viên đã làm/đạt hoạt động trong giáo trình nếu quan sát/điểm không xác nhận. Khi thiếu bằng chứng, dùng cách diễn đạt hướng dẫn như “Khi thực hành ..., con hãy thử ...”. Không biến workshop của buổi hiện tại thành hoạt động “các buổi tới”; không nhắc nội dung buổi sau.
- Dùng lịch sử đã lưu để so sánh theo thời gian, không biến dữ liệu cũ thành bằng chứng của buổi hiện tại. Trường currentTraitsReviewed=true nghĩa là giảng viên đã rà soát trạng thái từng em trong buổi này: selectedTraits liệt kê đặc điểm đang được ghi nhận; đặc điểm không có trong danh sách được xác nhận là không còn được ghi nhận ở buổi này.
- previousSavedFeedback chứa tối đa sáu nhận xét đã duyệt gần nhất của đúng học viên trong đúng lớp, sắp từ buổi mới nhất; buổi không có nhận xét sẽ không xuất hiện. Nếu buổi liền trước không có nhận xét, dùng mục gần nhất còn có trong danh sách để đối chiếu và nêu đúng số buổi của căn cứ đó.
- So sánh selectedTraits và previousTraitSnapshots với các nhận xét đã lưu. Nếu một khó khăn cũ tiếp tục được tick hôm nay, nêu rõ đây là biểu hiện còn được ghi nhận; nếu trước đây được ghi nhận nhưng hôm nay đã bỏ tick sau khi rà soát, có thể khen chuyển biến trong buổi này, không tuyên bố đã khắc phục lâu dài. Nếu một điểm mạnh cũ tiếp tục được tick, tuyên dương sự duy trì; nếu hôm nay không còn được ghi nhận, nhắc em duy trì lại bằng lời khuyên hỗ trợ, không kết luận sa sút chỉ từ một buổi.
- Chỉ gọi một hành vi là lặp lại/thường xuyên khi nhiều buổi trong lịch sử cùng ghi nhận điều đó. Nếu lịch sử chỉ có một nhận xét, nêu đúng một lần trước hoặc một buổi trước. Đặc điểm được trích từ nhận xét nhập tay nhưng không có snapshot cấu trúc chỉ là ghi nhận lịch sử, không phải trạng thái đã xác minh cho buổi này.
- Nếu currentTraitsReviewed không phải true, không suy luận rằng đặc điểm bị thiếu trong danh sách là đã cải thiện; khi đó chỉ dùng đặc điểm đang có, quan sát hiện tại hoặc điểm.
- Không nêu ngày cụ thể, không bịa dữ kiện, không chẩn đoán. Không lặp máy móc câu chữ giữa học viên.
- Giữ giọng trò chuyện tự nhiên, tôn trọng và có sự quan tâm như lời giảng viên gửi riêng cho gia đình. Tránh lối viết máy móc, cụm từ rập khuôn (“em vẫn còn...”, “em cần tiếp tục rèn...”), và tránh lặp cùng nhịp câu giữa các em.
- Không chép nguyên nhãn đặc điểm thành lời nhận xét. Hãy diễn đạt lại bằng ngôn ngữ đời thường, cụ thể; không lặp tên học viên nếu đại từ “con/em” đã đủ rõ.
- Không cố gắn chủ đề bài học vào mọi mục. Chỉ đưa chủ đề vào chỗ có liên hệ tự nhiên với quan sát hoặc lời khuyên; ưu tiên câu ngắn, rõ ý, đọc lên giống lời trao đổi của giảng viên.
- Tránh các cụm “Con rất...”, “Tuy nhiên...”, “vẫn còn tình trạng...”, “Điểm cần lưu ý là...”, “cần tiếp tục rèn...”. Đừng ghép các nhãn được tick thành câu khen/chê chung chung; khi chỉ có nhãn đặc điểm, nói đúng điều đang được ghi nhận, không bịa ví dụ hành vi.
- Mỗi mục là một lời nhắn ngắn, trọn ý và chân thật. Khi căn cứ ít, giữ câu ngắn; tránh thêm lời khuyên chung chung để lấp chỗ trống.
- Nếu các đặc điểm hiện tại được tick mâu thuẫn nhau (ví dụ tập trung và mất tập trung), không khẳng định đồng thời cả hai; ưu tiên quan sát/điểm buổi này hoặc lược bỏ kết luận chưa rõ.
- Mỗi mục strengths, improvements, advice tối đa hai câu ngắn; tổng hợp dữ liệu cá nhân, không liệt kê lại nguyên danh sách đặc điểm. Không được để nhận xét của các học viên giống nhau chỉ vì cùng được chọn một đặc điểm; dùng đúng quan sát/điểm riêng và chọn khía cạnh bài học phù hợp với em đó.${classMsgRules}
- ${schemaClosing}

Ngữ cảnh lớp và giáo trình dùng chung (class_context):
${JSON.stringify(classContext)}

Dữ liệu học viên:
${JSON.stringify(compactItems)}`;
}

async function createFeedbackDraftBatch(items, classContext) {
  if (!configured()) {
    const error = new Error('Gemini API key chưa được cấu hình cho backend.');
    error.code = 'gemini_not_configured';
    throw error;
  }
  if (!Array.isArray(items) || items.length > 20 || !classContext?.lesson) throw new Error('Batch cần tối đa 20 học viên và nội dung buổi học cho nhận xét chung.');
  const client = await getClient();

  const commentItemSchema = {
    type: 'object',
    properties: {
      student_ref: { type: 'string' },
      strengths: { type: 'string' },
      improvements: { type: 'string' },
      advice: { type: 'string' },
    },
    required: ['student_ref', 'strengths', 'improvements', 'advice'],
  };

  const chunks = [];
  if (items.length === 0) {
    chunks.push([]);
  } else {
    for (let i = 0; i < items.length; i += batchChunkSize) {
      chunks.push(items.slice(i, i + batchChunkSize));
    }
  }

  const chunkTasks = chunks.map((chunkItems, chunkIndex) => async () => {
    const includeClassMessage = chunkIndex === 0;
    const schema = includeClassMessage
      ? {
          type: 'object',
          properties: {
            class_message: { type: 'string' },
            comments: { type: 'array', items: commentItemSchema },
          },
          required: ['class_message', 'comments'],
        }
      : {
          type: 'object',
          properties: {
            comments: { type: 'array', items: commentItemSchema },
          },
          required: ['comments'],
        };
    const input = buildBatchPrompt(chunkItems, classContext, includeClassMessage);
    const maxOutputTokens = Math.min(6000, Math.max(800, chunkItems.length * 360 + (includeClassMessage ? 400 : 0)));
    const { response, usedModel } = await createInteractionWithFallback(client, input, schema, maxOutputTokens);
    if (response.status === 'incomplete') {
      const error = new Error('Gemini dừng trước khi hoàn thành batch. Hãy giảm số học viên trong một lượt hoặc thử lại.');
      error.code = 'ai_response_incomplete';
      throw error;
    }
    let parsed;
    try { parsed = JSON.parse(response.output_text || 'null'); }
    catch {
      const error = new Error('Gemini trả về batch chưa hoàn chỉnh hoặc sai định dạng.');
      error.code = 'invalid_ai_response';
      throw error;
    }
    if (!Array.isArray(parsed?.comments)) {
      const error = new Error('Gemini không trả về danh sách nhận xét hợp lệ.');
      error.code = 'invalid_ai_response';
      throw error;
    }
    if (includeClassMessage && (typeof parsed.class_message !== 'string' || !parsed.class_message.trim())) {
      const error = new Error('Gemini chưa trả nội dung nhận xét chung hợp lệ.');
      error.code = 'invalid_ai_response';
      throw error;
    }
    return { parsed, usedModel };
  });

  const chunkResults = await runWithConcurrency(chunkTasks, batchConcurrency);
  let allComments = chunkResults.flatMap(entry => entry.parsed.comments);
  let classMessageBody = chunkResults[0].parsed.class_message;
  let usedModel = chunkResults[0].usedModel;

  const corrected = await ensureBatchVietnameseDiacritics(client, allComments, classMessageBody);
  allComments = corrected.comments;
  classMessageBody = corrected.classMessageText;
  if (corrected.usedModel) usedModel = corrected.usedModel;
  const classMessage = `Kính chào Quý Phụ Huynh\n\nTrong buổi học thứ ${classContext.sessionNumber} của lớp ${classContext.classCode}, ${classMessageBody.trim()}\n\nCảm ơn Quý Phụ Huynh đã lắng nghe.`;
  return { comments: allComments, classMessage, model: usedModel };
}

async function createClassMessageDraft(classContext, cohortEvidence = [], reviewedFeedback = []) {
  if (!configured()) {
    const error = new Error('Gemini API key chưa được cấu hình cho backend.');
    error.code = 'gemini_not_configured';
    throw error;
  }
  if (!classContext?.lesson || !Number.isInteger(classContext.sessionNumber) || !classContext.classCode) {
    throw new Error('Thiếu thông tin lớp hoặc buổi học để tạo thông báo chung.');
  }
  const client = await getClient();
  const input = `Bạn viết nội dung cho một thông báo gửi nhóm Zalo phụ huynh bằng tiếng Việt tự nhiên.

Chỉ tạo PHẦN NỘI DUNG Ở GIỮA, ứng dụng sẽ tự thêm lời chào, số buổi/mã lớp và lời cảm ơn. Trả đúng JSON {"body":"..."}.
- Viết 1–3 câu ngắn, thân thiện, đúng ngữ cảnh giáo dục; bắt đầu bằng chữ thường vì phần này nối sau dấu phẩy.
- Dựa vào nội dung buổi học và phần điểm mạnh trích từ nhận xét cá nhân đã được giảng viên duyệt. Chỉ nêu một nét chung nếu nội dung tương tự xuất hiện trong ít nhất hai nhận xét đã duyệt riêng biệt; nếu không, chỉ tóm tắt nội dung buổi học. Có thể dùng số đếm đặc điểm tích cực đã tổng hợp nếu ít nhất hai học viên cùng được ghi nhận.
- Không nêu hoặc ám chỉ tên, mã, điểm, đặc điểm, nhận xét, tình trạng hay hành vi riêng của bất kỳ học viên nào. Không phê bình cá nhân, không nhắc khó khăn riêng, không kết luận cả lớp tập trung/hoàn thành/đạt kết quả.
- Không viết lời chào, số buổi, mã lớp, lời cảm ơn, lời mời phụ huynh trò chuyện hoặc yêu cầu/bài tập. Tránh “Chào các gia đình”.
- Nếu không có chủ đề/nội dung buổi học, chỉ viết: “Nội dung buổi học sẽ được cập nhật sau.”

Thông tin buổi/lớp:
${JSON.stringify(classContext)}

Các nét chung đã tổng hợp (mỗi số lượng chỉ tính học viên đã chọn đặc điểm cho buổi hiện tại):
${JSON.stringify(cohortEvidence)}

Điểm mạnh trích từ nhận xét đã duyệt của từng học viên (mỗi mục thuộc một học viên khác nhau; đã bỏ tên, chỉ tổng hợp chủ đề lặp lại):
${JSON.stringify(reviewedFeedback)}`;
  const schema = {
    type: 'object',
    properties: { body: { type: 'string' } },
    required: ['body'],
  };
  let { response, usedModel } = await createInteractionWithFallback(client, input, schema, 500);
  if (response.status === 'incomplete') {
    const error = new Error('Gemini chưa hoàn tất thông báo chung. Hãy thử tạo lại.');
    error.code = 'ai_response_incomplete';
    throw error;
  }
  let parsed;
  try { parsed = JSON.parse(response.output_text || 'null'); }
  catch {
    const error = new Error('Gemini trả về thông báo chung sai định dạng.');
    error.code = 'invalid_ai_response';
    throw error;
  }
  if (typeof parsed?.body !== 'string' || !parsed.body.trim()) {
    const error = new Error('Gemini chưa trả nội dung thông báo chung hợp lệ.');
    error.code = 'invalid_ai_response';
    throw error;
  }
  const corrected = await ensureVietnameseDiacritics(client, parsed, schema, 500,
    value => value && outputHasVietnameseDiacritics(value.body));
  parsed = corrected.output;
  if (corrected.usedModel) usedModel = corrected.usedModel;
  const body = parsed.body.trim();
  const classMessage = `Kính chào Quý Phụ Huynh\n\nTrong buổi học thứ ${classContext.sessionNumber} của lớp ${classContext.classCode}, ${body}\n\nCảm ơn Quý Phụ Huynh đã lắng nghe.`;
  return { classMessage, model: usedModel };
}

module.exports = { configured, createFeedbackDraft, createFeedbackDraftBatch, createClassMessageDraft, model, fallbackModel };
