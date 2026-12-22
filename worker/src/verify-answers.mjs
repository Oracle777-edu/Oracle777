// Серверная проверка результатов прохождения тестов (п. 4: проверять результаты на сервере там, где это возможно).
// Словарь правильных ответов берётся из банка вопросов самого сайта (16 440 вопросов из index-v76.js).
// Браузер присылает только выбор студента: { "<questionId>": <выбранный индекс ответа> } (или список [{qid, a}]).
// Сервер САМ определяет, сколько вопросов из реального банка отвечено и сколько из них верно.

import { QUESTION_BANK_TEXT } from './question-bank.mjs';

let _bankMap = null;
export function getQuestionBankMap() {
  if (_bankMap) return _bankMap;
  const obj = Object.create(null);
  const parts = QUESTION_BANK_TEXT.split(',');
  for (const p of parts) {
    const colon = p.lastIndexOf(':');
    if (colon <= 0) continue;
    const id = p.slice(0, colon);
    const val = Number(p.slice(colon + 1));
    if (id && Number.isInteger(val)) obj[id] = val;
  }
  _bankMap = obj;
  return _bankMap;
}

export function gradeQuestionAnswers(rawAnswers, maxItems = 200) {
  const bank = getQuestionBankMap();
  const out = { attempts: 0, correct: 0, invalidChoices: 0, unknownQuestions: 0 };
  let entries = [];
  if (Array.isArray(rawAnswers)) {
    for (const it of rawAnswers.slice(0, maxItems)) {
      if (it && typeof it === 'object' && typeof it.qid === 'string') entries.push([it.qid, it.a ?? it.choice]);
    }
  } else if (rawAnswers && typeof rawAnswers === 'object') {
    for (const k of Object.keys(rawAnswers).slice(0, maxItems)) entries.push([k, rawAnswers[k]]);
  } else {
    return { ...out, error: 'answers_must_be_object_or_array' };
  }

  const seen = new Set(); // внутри одного события один и тот же qid учитывается один раз
  for (const [qid, choice] of entries) {
    if (typeof qid !== 'string' || qid.length > 80 || seen.has(qid)) continue;
    seen.add(qid);
    const key = bank[qid];
    if (key === undefined) { out.unknownQuestions++; continue; } // несуществующий в банке вопрос сервером не признаётся!
    if (!Number.isInteger(choice) || choice < 0 || choice > 12) { out.invalidChoices++; continue; }
    out.attempts += 1;
    if (choice === key) out.correct += 1;
  }
  return out;
}
