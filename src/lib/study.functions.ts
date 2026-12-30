import { z } from 'zod';
import { signedInFn, ZiteError } from 'zitejs/start';
import { zite } from 'zitejs/db';
import { integrations } from 'zitejs/integrations';

const sourceTypes = ['pdf', 'notes', 'markdown', 'text'] as const;
const assetTypes = ['flashcards', 'quiz', 'mindmap', 'audio_script', 'cornell_notes', 'cheat_sheet', 'feynman_review', 'study_guide', 'study_plan', 'comparison_matrix', 'diagram', 'slideshow'] as const;
type Agent = 'Researcher' | 'Tutor' | 'QuizMaster' | 'Editor' | 'Visualizer';
const asText = (v: unknown) => typeof v === 'string' ? v : '';
async function ownedProject(projectId: string, userId: string) {
  const project = await zite.projects.findOne({ id: projectId });
  if (!project || ![project.owner ?? []].flat().includes(userId)) throw new ZiteError('Project not found', 'NOT_FOUND');
  return project;
}
async function projectSources(projectId: string) {
  const { records } = await zite.sources.findAll({ filters: { projectId }, sort: [{ field: 'createdAt', direction: 'asc' }], limit: 40, fields: ['title', 'type', 'rawText', 'pageOrSectionMap'] });
  return records.map((s, i) => ({ id: s.id, label: 'S' + (i + 1), title: asText(s.title) || 'Untitled source', type: asText(s.type), text: asText(s.rawText).slice(0, 12000), map: asText(s.pageOrSectionMap) }));
}
function chooseAgent(input: string): Agent {
  const mention = input.match(/@(Researcher|Tutor|QuizMaster|Editor|Visualizer)/i)?.[1]?.toLowerCase();
  if (mention === 'researcher') return 'Researcher';
  if (mention === 'tutor') return 'Tutor';
  if (mention === 'quizmaster') return 'QuizMaster';
  if (mention === 'editor') return 'Editor';
  if (mention === 'visualizer') return 'Visualizer';
  if (/graph|plot this|diagram|explain visually|compare .+ and .+|slideshow|slide deck|presentation/i.test(input)) return 'Visualizer';
  if (/quiz|test me|test my|active recall|multiple.choice|cloze|fill.in.the.blank|flashcard/i.test(input)) return 'QuizMaster';
  if (/study guide|cheat sheet|cornell|outline|audio overview|podcast|audio script|summari[sz]e|notes/i.test(input)) return 'Editor';
  if (/compare|cross.reference|research|latest|web search|find sources|what do experts/i.test(input)) return 'Researcher';
  return 'Tutor';
}
async function callGemini(prompt: string, options: { webSearch?: boolean; json?: boolean; maxTokens?: number } = {}) {
  const { accessToken } = await integrations.get('gemini');
  const body: Record<string, unknown> = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.35, maxOutputTokens: options.maxTokens ?? 2600, ...(options.json ? { responseMimeType: 'application/json' } : {}) },
    ...(options.webSearch ? { tools: [{ google_search: {} }] } : {}),
  };
  const response = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=' + encodeURIComponent(accessToken), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) { console.error('Gemini generation failed', response.status, await response.text()); throw new ZiteError('The AI service could not complete this request. Please try again.', 'INTERNAL_ERROR'); }
  const result = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; groundingMetadata?: unknown }> };
  const text = result.candidates?.[0]?.content?.parts?.map(p => p.text ?? '').join('').trim() ?? '';
  if (!text) throw new ZiteError('The AI returned an empty response. Please try again.', 'INTERNAL_ERROR');
  return { text, grounding: result.candidates?.[0]?.groundingMetadata ?? null };
}
function parseJson(text: string): any {
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(cleaned); } catch { return { content: text }; }
}
export const listStudyProjects = signedInFn({ method: 'GET', description: "Lists the signed-in user's study projects" }).handler(async ({ context }) => {
  const { records } = await zite.projects.findAll({ filters: { owner: context.user.id }, sort: [{ field: 'createdAt', direction: 'desc' }], limit: 200, fields: ['name', 'subject', 'description', 'createdAt', 'owner', 'examDate'] });
  return records.map(p => ({ id: p.id, name: p.name ?? 'Untitled project', subject: p.subject ?? '', description: p.description ?? '', createdAt: p.createdAt ?? '', examDate: p.examDate ?? '' }));
});
export const createStudyProject = signedInFn({ method: 'POST', description: 'Creates a study project for the signed-in user' }).validator(z.object({ name: z.string().trim().min(1).max(120), subject: z.string().trim().max(120).default(''), examDate: z.string().optional() })).handler(async ({ data, context }) => {
  const project = await zite.projects.create({ record: { name: data.name, subject: data.subject, description: '', owner: context.user.id, examDate: data.examDate || null } });
  return { id: project.id, name: project.name ?? data.name, subject: project.subject ?? data.subject };
});
export const getStudyWorkspace = signedInFn({ method: 'GET', description: 'Loads sources, messages and study assets for one owned project' }).validator(z.object({ projectId: z.string() })).handler(async ({ data, context }) => {
  const project = await ownedProject(data.projectId, context.user.id);
  const [sourceRows, messageRows, assetRows, mistakeRows] = await Promise.all([
    zite.sources.findAll({ filters: { projectId: data.projectId }, sort: [{ field: 'createdAt', direction: 'desc' }], limit: 500 }),
    zite.messages.findAll({ filters: { projectId: data.projectId }, sort: [{ field: 'createdAt', direction: 'asc' }], limit: 500 }),
    zite.studyAssets.findAll({ filters: { projectId: data.projectId }, sort: [{ field: 'createdAt', direction: 'desc' }], limit: 200 }),
    zite.mistakeLog.findAll({ filters: { projectId: data.projectId }, limit: 500 }),
  ]);
  return {
    sources: sourceRows.records.map(s => ({ id: s.id, title: s.title ?? '', type: s.type ?? 'text', rawText: s.rawText ?? '', pageOrSectionMap: s.pageOrSectionMap ?? '', metadataJson: s.metadataJson ?? '', createdAt: s.createdAt ?? '' })),
    messages: messageRows.records.map(m => ({ id: m.id, role: m.role ?? 'assistant', content: m.content ?? '', agentTag: m.agentTag ?? '', widgetType: m.widgetType ?? '', widgetPayloadJson: m.widgetPayloadJson ?? '{}', reasoningStepsJson: m.reasoningStepsJson ?? '[]', citationsJson: m.citationsJson ?? '[]', createdAt: m.createdAt ?? '' })),
    assets: assetRows.records.map(a => ({ id: a.id, type: a.type ?? 'flashcards', title: a.title ?? '', contentJson: a.contentJson ?? '{}', masteryScore: a.masteryScore ?? 0, createdAt: a.createdAt ?? '' })),
    mistakes: mistakeRows.records.map(m => ({ id: m.id, topic: m.topic ?? '', questionText: m.questionText ?? '', userAnswer: m.userAnswer ?? '', correctAnswer: m.correctAnswer ?? '', aiExplanation: m.aiExplanation ?? '', reviewedCount: m.reviewedCount ?? 0 })),
    examDate: project.examDate ?? ''
  };
});
export const saveStudySource = signedInFn({ method: 'POST', description: 'Saves an uploaded or pasted study source to the active project' }).validator(z.object({ projectId: z.string(), title: z.string().trim().min(1).max(200), type: z.enum(sourceTypes), rawText: z.string().max(2000000), pageOrSectionMap: z.string().max(200000).default(''), fileUrl: z.string().url().optional(), fileName: z.string().max(255).optional() })).handler(async ({ data, context }) => {
  await ownedProject(data.projectId, context.user.id);
  const row = await zite.sources.create({ record: { title: data.title, projectId: data.projectId, type: data.type, rawText: data.rawText, pageOrSectionMap: data.pageOrSectionMap, metadataJson: JSON.stringify({ fileUrl: data.fileUrl ?? null, fileName: data.fileName ?? null }) } });
  return { id: row.id, title: row.title ?? data.title, type: row.type ?? data.type };
});
export const createStudyAsset = signedInFn({ method: 'POST', description: 'Saves a generated study aid to the active project' }).validator(z.object({ projectId: z.string(), type: z.enum(assetTypes), title: z.string().trim().min(1).max(200), contentJson: z.string().max(500000) })).handler(async ({ data, context }) => {
  await ownedProject(data.projectId, context.user.id);
  const row = await zite.studyAssets.create({ record: { projectId: data.projectId, type: data.type, title: data.title, contentJson: data.contentJson, masteryScore: 0 } });
  return { id: row.id, title: row.title ?? data.title, type: row.type ?? data.type };
});
export const sendStudyMessage = signedInFn({ method: 'POST', description: 'Orchestrates specialist study agents over the active project sources and returns inline study widgets' })
.validator(z.object({ projectId: z.string(), content: z.string().trim().min(1).max(12000) }))
.handler(async ({ data, context }) => {
  const project = await ownedProject(data.projectId, context.user.id);
  await zite.messages.create({ record: { projectId: data.projectId, role: 'user', content: data.content, agentTag: 'learner', reasoningStepsJson: '[]', citationsJson: '[]', widgetType: '', widgetPayloadJson: '{}' } });
  const sources = await projectSources(data.projectId);
  const agent = chooseAgent(data.content);
  const intent = /make (a )?slideshow|slide deck|presentation on/i.test(data.content) ? 'slideshow_widget' : /compare .+ and .+|comparison matrix/i.test(data.content) ? 'matrix_widget' : /graph this function|plot this data|graph |plot /i.test(data.content) ? 'graph_widget' : /diagram this|explain visually|draw a diagram/i.test(data.content) ? 'diagram_widget' : /quiz|test me|test my|active recall/i.test(data.content) ? 'quiz' : /flashcard/i.test(data.content) ? 'flashcards' : /diagram|mind ?map|concept map/i.test(data.content) ? 'mindmap' : /feynman/i.test(data.content) ? 'feynman_review' : /cloze|fill.in.the.blank/i.test(data.content) ? 'cloze' : '';
  const sourceContext = sources.map(s => '[' + s.label + '] ' + s.title + '\n' + s.text).join('\n\n---\n\n').slice(0, 48000);
  const routeSummary = 'Orchestrator routed this turn to @' + agent + (agent === 'Researcher' ? ' with web grounding enabled.' : ' using the active project library.');
  const workerInstructions: Record<Agent, string> = {
    Researcher: 'Cross-reference claims across the provided sources. Where useful, use Google Search grounding to check current external context. Clearly separate course-source evidence from external context. Cite source labels.',
    Tutor: 'Teach with a Socratic style: start with a clear mental model, ask a focused guiding question, scaffold rather than simply giving away the answer, and cite source labels.',
    QuizMaster: 'Focus on retrieval practice and diagnostic feedback. If a quiz or flashcards were requested, populate the widget JSON. Do not claim mastery until learner answers.',
    Editor: 'Act as a study editor. Organize material into concise, accurate, structured study notes or a study guide. Cite source labels.',
    Visualizer: 'Act as a visual learning specialist. Generate precise graph data, visual diagrams, comparison matrices, or presentation slides according to the requested intent. Return structured JSON, never raw executable code.',
  };
  const widgetSpec = intent ? 'Return widgetType "' + intent + '" and widgetPayload JSON. For quiz: {title,questions:[{question,options:[...],answerIndex,explanation,topic}]}. For flashcards: {title,cards:[{front,back,topic}]}. For mindmap: {title,mermaid}. For feynman_review: {title,prompt,rubric:[...],concept}. For cloze: {title,items:[{textWithBlank,answer,hint,topic}]}. For graph_widget: {title,chartType,xKey,series:[{dataKey,label}],data:[{x,y}],equation}. For matrix_widget: {title,columns,rows:[{label,values}]}. For diagram_widget: {title,kind,mermaid,nodes:[{id,label,x,y,shape}],edges:[{from,to,label}],steps:[{label,description}]}. For slideshow_widget: {title,slides:[{title,bullets,equation,visual,speakerNotes}]}. Otherwise widgetType empty and payload {}.' : 'Return widgetType empty and payload {} unless an inline study widget is clearly requested.';
  const prompt = [
    'You are the worker agent @' + agent + ' in Prism Study Workspace. Active project: ' + (project.name ?? 'Study project') + ' (' + (project.subject ?? 'general') + ').',
    workerInstructions[agent],
    'Return ONLY valid JSON with keys: content (Markdown string), widgetType, widgetPayload (object), citations (array of {sourceId,label,title,section,line}), activity (array of short user-safe tool/action summaries). Do not provide hidden chain-of-thought. Activity is a concise audit trail, not private reasoning.',
    'Citations should use only source labels that exist. Prefer a section heading or line number if present. Cite inline as [S1] in the content.',
    intent === 'graph_widget' ? 'For graph_widget return {title,chartType:"line"|"scatter"|"bar",xKey:"x",series:[{dataKey:"y",label}],data:[{x:"...",y:0}],equation?:"..."}. Sample function x values across -10 to 10; return numeric coordinates.' : '',
    intent === 'matrix_widget' ? 'For matrix_widget return {title,columns:[...],rows:[{label,values:[...]}]} with criteria as rows and both subjects as columns.' : '',
    intent === 'diagram_widget' ? 'For diagram_widget return {title,kind:"svg"|"mermaid",mermaid?:"flowchart TD...",nodes:[{id,label,x,y,shape}],edges:[{from,to,label}],steps:[{label,description}]}. Create domain-specific geometric, physics vector, circuit, molecular, cell or coordinate SVG diagram; use Mermaid for general topics.' : '',
    intent === 'slideshow_widget' ? 'For slideshow_widget return {title,slides:[{title,bullets:[...],equation?:"LaTeX",visual?:"flowchart TD...",speakerNotes:"..."}]}. Make 6-10 slides.' : '',
    widgetSpec,
    'ACTIVE PROJECT SOURCES:\n' + (sourceContext || 'No project sources yet. Say when the answer cannot be grounded in course material.'),
    'LEARNER REQUEST:\n' + data.content,
  ].join('\n\n');
  const generated = await callGemini(prompt, { webSearch: agent === 'Researcher', json: true, maxTokens: 3600 });
  const parsed = parseJson(generated.text);
  const answer = asText(parsed.content) || generated.text;
  const citations = Array.isArray(parsed.citations) ? parsed.citations.filter((c: any) => sources.some(s => s.id === c.sourceId || s.label === c.label)).map((c: any) => ({ sourceId: c.sourceId ?? sources.find(s => s.label === c.label)?.id, label: c.label, title: c.title ?? sources.find(s => s.id === c.sourceId)?.title, section: c.section ?? '', line: Number(c.line) || 1 })) : [];
  const activity = [routeSummary, 'Loaded ' + sources.length + ' source(s) for the active project.', ...(Array.isArray(parsed.activity) ? parsed.activity.slice(0, 5).map(asText) : []), ...(agent === 'Researcher' ? ['Requested Google Search grounding for current context.'] : []), 'Prepared ' + (parsed.widgetType || 'Markdown response') + ' output.'];
  const widgetType = ['quiz','flashcards','mindmap','feynman_review','cloze','graph_widget','matrix_widget','diagram_widget','slideshow_widget'].includes(parsed.widgetType) ? parsed.widgetType : '';
  const widgetPayload = widgetType ? (parsed.widgetPayload ?? {}) : {};
  if (widgetType === 'flashcards' && Array.isArray(widgetPayload.cards)) {
    widgetPayload.cards = widgetPayload.cards.map((c: any, i: number) => ({ id: c.id || 'card-' + i, easeFactor: 2.5, interval: 0, repetitions: 0, mastery: 0, ...c }));
    const deck = await zite.studyAssets.create({ record: { projectId: data.projectId, type: 'flashcards', title: asText(widgetPayload.title) || 'Chat flashcards', contentJson: JSON.stringify(widgetPayload), masteryScore: 0 } });
    widgetPayload.assetId = deck.id;
  }
  if (widgetType === 'slideshow_widget' && Array.isArray(widgetPayload.slides)) {
    const deck = await zite.studyAssets.create({ record: { projectId: data.projectId, type: 'slideshow', title: asText(widgetPayload.title) || 'Chat slideshow', contentJson: JSON.stringify(widgetPayload), masteryScore: 0 } });
    widgetPayload.assetId = deck.id;
  }
  const payload = JSON.stringify(widgetPayload);
  const saved = await zite.messages.create({ record: { projectId: data.projectId, role: 'assistant', content: answer, agentTag: agent, reasoningStepsJson: JSON.stringify(activity), citationsJson: JSON.stringify(citations), widgetType, widgetPayloadJson: payload } });
  return { id: saved.id, content: answer, agentTag: agent, activity, citations, widgetType, widgetPayload: widgetType ? widgetPayload : null };
});
export const generateStudyAsset = signedInFn({ method: 'POST', description: 'Generates source-grounded study assets and saves them to the active project' })
.validator(z.object({ projectId: z.string(), type: z.enum(assetTypes), prompt: z.string().max(4000).default(''), title: z.string().max(200).optional() }))
.handler(async ({ data, context }) => {
  await ownedProject(data.projectId, context.user.id);
  const sources = await projectSources(data.projectId);
  if (!sources.length) throw new ZiteError('Add at least one source to this project before generating study materials.', 'BAD_REQUEST');
  const project = await ownedProject(data.projectId, context.user.id);
  const spec: Record<string,string> = {
    flashcards: 'JSON shape {title,cards:[{id,front,back,topic,easeFactor,interval,repetitions,dueAt,mastery}]} with 12-20 useful cards. Use SM-2 defaults easeFactor 2.5, interval 0, repetitions 0.',
    quiz: 'JSON shape {title,questions:[{question,options:[4 strings],answerIndex,explanation,topic,difficulty}]} with 10 adaptive questions.',
    mindmap: 'JSON shape {title,mermaid} where mermaid is a valid flowchart TD diagram with concise node ids and labels.',
    audio_script: 'JSON shape {title,hosts:[{name,voice,lines:[{speaker,text,sourceLabel}]}],transcript}. Write a natural two-host conversational Audio Overview, about 5-7 minutes when spoken, with alternating hosts, analogies, recap and source attribution. voice values should be female or male.',
    cornell_notes: 'JSON shape {title,topic,notes:[{cue,notes,summary}],keyTerms:[{term,definition}]} structured Cornell notes.',
    cheat_sheet: 'JSON shape {title,formulas:[{name,expression,variables,whenToUse}],concepts:[{name,definition,example}],commonMistakes:[...]}.',
    feynman_review: 'JSON shape {title,concepts:[{concept,plainExplanation,analogy,knowledgeChecks:[...],commonGap}]} with simple explanations and knowledge gaps.',
    study_guide: 'JSON shape {title,sections:[{heading,summary,keyPoints:[...],examples:[...],sourceLabels:[...]}],glossary:[{term,definition}],reviewQuestions:[...]} with a polished, comprehensive study guide.',
    study_plan: 'JSON shape {title,days:[{date,focus,tasks:[...],reviewTopics:[...],minutes}]} create a realistic day-by-day spaced repetition schedule ending on the exam date.',
    comparison_matrix: 'JSON shape {title,columns:[...],rows:[{label,values:[...]}]} compare the requested concepts across useful criteria.',
    diagram: 'JSON shape {title,kind,mermaid,nodes:[{id,label,x,y,shape}],edges:[{from,to,label}],steps:[{label,description}]} make a subject-specific visual diagram; Mermaid is acceptable for generic flowcharts.',
    slideshow: 'JSON shape {title,slides:[{title,bullets:[...],equation,visual,speakerNotes}]} create 6-10 slides with visual ideas, math equations and detailed presenter notes.',
  };
  const prompt = ['Create a high-quality ' + data.type + ' study asset from the supplied project sources. Exam date: ' + (project.examDate || 'not set') + '. ' + data.prompt, spec[data.type], 'Ground every item in the source material. Do not invent facts. Include source labels S1 etc in relevant items. Output only valid JSON.', 'SOURCES:\n' + sources.map(s => '[' + s.label + '] ' + s.title + '\n' + s.text).join('\n\n---\n\n').slice(0, 50000)].join('\n\n');
  const result = await callGemini(prompt, { json: true, maxTokens: data.type === 'audio_script' ? 8000 : 5000 });
  const parsed = parseJson(result.text);
  if (data.type === 'flashcards' && Array.isArray(parsed.cards)) parsed.cards = parsed.cards.map((c: any, i: number) => ({ id: c.id || 'card-' + i, easeFactor: 2.5, interval: 0, repetitions: 0, mastery: 0, ...c }));
  const title = data.title?.trim() || asText(parsed.title) || data.type.replaceAll('_',' ');
  const saved = await zite.studyAssets.create({ record: { projectId: data.projectId, type: data.type, title, contentJson: JSON.stringify(parsed), masteryScore: 0 } });
  return { id: saved.id, title, type: data.type, content: parsed };
});
export const gradeFlashcard = signedInFn({ method: 'POST', description: 'Updates a flashcard SM-2 schedule and asset mastery score' })
.validator(z.object({ projectId: z.string(), assetId: z.string(), cardId: z.string(), quality: z.number().int().min(0).max(5) }))
.handler(async ({ data, context }) => {
  await ownedProject(data.projectId, context.user.id);
  const asset = await zite.studyAssets.findOne({ id: data.assetId });
  if (!asset || asset.projectId !== data.projectId) throw new ZiteError('Study deck not found', 'NOT_FOUND');
  const content = parseJson(asText(asset.contentJson));
  const cards = Array.isArray(content.cards) ? content.cards : [];
  const card = cards.find((c: any) => c.id === data.cardId);
  if (!card) throw new ZiteError('Flashcard not found', 'NOT_FOUND');
  const q = data.quality;
  let reps = Number(card.repetitions) || 0, interval = Number(card.interval) || 0, ef = Number(card.easeFactor) || 2.5;
  if (q < 3) { reps = 0; interval = 1; } else { reps += 1; interval = reps === 1 ? 1 : reps === 2 ? 6 : Math.max(1, Math.round(interval * ef)); }
  ef = Math.max(1.3, ef + (0.1 - (5-q) * (0.08 + (5-q) * 0.02)));
  card.repetitions = reps; card.interval = interval; card.easeFactor = ef; card.dueAt = new Date(Date.now() + interval * 86400000).toISOString(); card.mastery = q;
  const mastered = cards.filter((c: any) => Number(c.mastery) >= 4).length;
  const masteryScore = cards.length ? Math.round(mastered / cards.length * 100) : 0;
  await zite.studyAssets.update({ id: data.assetId, record: { contentJson: JSON.stringify(content), masteryScore } });
  return { masteryScore, card };
});

export const gradeFeynmanAnswer = signedInFn({ method: 'POST', description: 'Scores a learner explanation against the active project sources and identifies knowledge gaps' })
.validator(z.object({ projectId: z.string(), concept: z.string().min(1).max(500), answer: z.string().min(10).max(8000) }))
.handler(async ({ data, context }) => {
  await ownedProject(data.projectId, context.user.id);
  const sources = await projectSources(data.projectId);
  const prompt = 'Evaluate the learner explanation using this concept and source material. Return only JSON {score:0-100, strengths:[...], gaps:[...], improvedExplanation:string, followUpQuestion:string}. Be encouraging, specific, accurate, and identify misconceptions.\nCONCEPT: ' + data.concept + '\nLEARNER EXPLANATION: ' + data.answer + '\nSOURCES:\n' + sources.map(s => '[' + s.label + '] ' + s.title + '\n' + s.text).join('\n\n').slice(0, 40000);
  const result = await callGemini(prompt, { json: true, maxTokens: 1400 });
  return parseJson(result.text);
});

export const logStudyMistake = signedInFn({ method: 'POST', description: 'Logs an incorrect quiz response for targeted review' })
.validator(z.object({ projectId:z.string(), topic:z.string().max(500).default('General'), questionText:z.string().min(1).max(4000), userAnswer:z.string().max(2000), correctAnswer:z.string().max(2000), aiExplanation:z.string().max(4000).default('') }))
.handler(async ({data,context})=>{ await ownedProject(data.projectId,context.user.id); const row=await zite.mistakeLog.create({record:{id2:'mistake-'+Date.now()+'-'+Math.random().toString(36).slice(2,7),projectId:data.projectId,topic:data.topic,questionText:data.questionText,userAnswer:data.userAnswer,correctAnswer:data.correctAnswer,aiExplanation:data.aiExplanation,reviewedCount:0}}); return {id:row.id,topic:row.topic}; });

export const reviewStudyMistake = signedInFn({ method: 'POST', description: 'Increments the review count for a logged mistake' })
.validator(z.object({ projectId:z.string(), mistakeId:z.string() }))
.handler(async ({data,context})=>{ await ownedProject(data.projectId,context.user.id); const row=await zite.mistakeLog.findOne({id:data.mistakeId}); if(!row || row.projectId!==data.projectId) throw new ZiteError('Mistake not found','NOT_FOUND'); const reviewedCount=(row.reviewedCount||0)+1; await zite.mistakeLog.update({id:data.mistakeId,record:{reviewedCount}}); return {reviewedCount}; });

export const updateProjectExamDate = signedInFn({ method: 'POST', description: 'Sets or clears a project exam date' })
.validator(z.object({projectId:z.string(),examDate:z.string().optional()}))
.handler(async ({data,context})=>{await ownedProject(data.projectId,context.user.id);await zite.projects.update({id:data.projectId,record:{examDate:data.examDate||null}});return {examDate:data.examDate||''};});

export const generateOralExamQuestion = signedInFn({ method: 'POST', description: 'Generates an oral exam question grounded in project sources' })
.validator(z.object({projectId:z.string(),topic:z.string().max(500).default('')}))
.handler(async ({data,context})=>{await ownedProject(data.projectId,context.user.id);const sources=await projectSources(data.projectId);const r=await callGemini('Create one oral-exam question from these sources. Return JSON {question,topic,idealAnswer,followUp}. Focus on explanation and reasoning. Topic hint: '+data.topic+'\nSOURCES:\n'+sources.map(s=>'['+s.label+'] '+s.title+'\n'+s.text).join('\n\n').slice(0,35000),{json:true,maxTokens:1000});return parseJson(r.text);});

export const gradeOralExamAnswer = signedInFn({ method: 'POST', description: 'Grades a spoken oral exam answer against project sources' })
.validator(z.object({projectId:z.string(),question:z.string().min(1).max(3000),answer:z.string().min(3).max(8000)}))
.handler(async ({data,context})=>{await ownedProject(data.projectId,context.user.id);const sources=await projectSources(data.projectId);const r=await callGemini('Grade this spoken exam response. Return JSON {score:0-100,feedback,correctPoints:[...],gaps:[...],modelAnswer,followUpQuestion}. Be fair and source-grounded.\nQUESTION: '+data.question+'\nANSWER: '+data.answer+'\nSOURCES:\n'+sources.map(s=>'['+s.label+'] '+s.text).join('\n').slice(0,35000),{json:true,maxTokens:1400});return parseJson(r.text);});
