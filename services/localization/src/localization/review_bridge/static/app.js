'use strict';
let csrf = '',
  project,
  busy = false;
const edits = new Map();
const subEdits = new Map();
const notice = document.querySelector('#notice');
const cues = document.querySelector('#cues');
const subs = document.querySelector('#subs');
const subsSection = document.querySelector('#subs-section');
const saveSubsButton = document.querySelector('#save-subs');
const voiceHeading = document.querySelector('#voice-heading');
const preview = document.querySelector('#preview');
const batchButton = document.querySelector('#batch');
const batchHint = document.querySelector('#batch-hint');
const jobs = new Map();
const message = (text) => {
  notice.textContent = text;
};
async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'X-Review-CSRF': csrf,
      ...options.headers,
    },
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(
      response.status === 409
        ? 'Có thay đổi mới. Bản nhập của bạn vẫn được giữ. Tải bản mới rồi kiểm tra trước khi lưu.'
        : result.error || 'Không kết nối được. Thử lại.',
    );
    error.status = response.status;
    throw error;
  }
  return result;
}
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function field(parent, labelText, value, type) {
  const label = element('label', labelText);
  const input = document.createElement(
    type === 'textarea' ? 'textarea' : 'input',
  );
  if (type !== 'textarea') {
    input.type = type;
    input.min = '0';
    input.step = '1';
  }
  input.value = value;
  input.required = type !== 'textarea';
  label.append(input);
  parent.append(label);
  return input;
}
// The lines the reviewer changed: an edit put back to what is saved is not one.
function changedEdits() {
  if (!project) return [];
  const changed = [];
  for (const [id, values] of edits) {
    const cue = project.cues.find((c) => c.id === id);
    if (
      cue &&
      (values.text !== cue.text_vi ||
        values.start_ms !== cue.start_ms ||
        values.end_ms !== cue.end_ms)
    )
      changed.push({ cueId: id, ...values });
  }
  return changed;
}
const sourceSub = () => project && project.caption_mode === 'source_sub';
// The subtitle lines the reviewer changed (a source_sub project only).
function changedSubEdits() {
  if (!sourceSub()) return [];
  const changed = [];
  for (const [id, values] of subEdits) {
    const line = project.sub_cues.find((c) => c.id === id);
    if (
      line &&
      (values.text.trim() !== line.text_vi ||
        values.start_ms !== line.start_ms ||
        values.end_ms !== line.end_ms)
    )
      changed.push({ subId: id, ...values });
  }
  return changed;
}
function updateBatch() {
  const voiceCount = changedEdits().length;
  const subCount = changedSubEdits().length;
  const count = voiceCount + subCount;
  const pending = project && localStorage.getItem(jobKey());
  saveSubsButton.textContent = subCount
    ? `Lưu phụ đề (${subCount} dòng đã sửa)`
    : 'Lưu phụ đề';
  saveSubsButton.disabled = busy || !subCount || Boolean(pending);
  if (sourceSub() && subCount && !voiceCount) {
    batchButton.textContent = `Lưu phụ đề (${subCount} dòng đã sửa)`;
    batchHint.textContent =
      'Chỉ phụ đề được lưu. Không có câu nào cần tạo lại giọng.';
  } else {
    batchButton.textContent = count
      ? `Lưu & tạo lại giọng (${count} ${sourceSub() ? 'mục' : 'câu'} đã sửa)`
      : 'Lưu & tạo lại giọng';
    batchHint.textContent = count
      ? sourceSub()
        ? 'Phụ đề và lời đọc đã sửa được lưu cùng lúc; chỉ lời đọc đã sửa được tạo lại giọng.'
        : 'Chỉ những câu đã sửa được lưu và tạo lại giọng.'
      : sourceSub()
        ? 'Sửa phụ đề hoặc lời đọc bên phải, rồi bấm một lần cho tất cả.'
        : 'Sửa phụ đề bên phải, rồi bấm một lần cho tất cả.';
  }
  batchButton.disabled = busy || !count || Boolean(pending);
  if (pending)
    batchHint.textContent = 'Đang có yêu cầu tạo giọng. Chờ kết quả rồi bấm tiếp.';
  for (const article of cues.querySelectorAll('.cue'))
    article.classList.toggle(
      'edited',
      changedEdits().some((e) => `cue-${e.cueId}` === article.dataset.cue),
    );
  for (const article of subs.querySelectorAll('.cue'))
    article.classList.toggle(
      'edited',
      changedSubEdits().some((e) => `sub-${e.subId}` === article.dataset.sub),
    );
}
function jobKey() {
  return `review-job:${project.aweme_id}:g${project.generation}`;
}
function draftKey() {
  return `review-draft:${project.aweme_id}:g${project.generation}`;
}
// Unsaved edits survive a lost session, a reload or a closed tab; only projects with their own
// subtitle track keep drafts, voice projects behave as before.
function persistDrafts() {
  if (project?.caption_mode !== 'source_sub') return;
  if (!edits.size && !subEdits.size) localStorage.removeItem(draftKey());
  else
    localStorage.setItem(
      draftKey(),
      JSON.stringify({ edits: [...edits], subEdits: [...subEdits] }),
    );
}
function restoreDrafts() {
  if (project.caption_mode !== 'source_sub' || edits.size || subEdits.size) return;
  try {
    const saved = JSON.parse(localStorage.getItem(draftKey()) || 'null');
    for (const [id, v] of saved?.edits || []) edits.set(id, v);
    for (const [id, v] of saved?.subEdits || []) subEdits.set(id, v);
  } catch {
    localStorage.removeItem(draftKey());
  }
}
function render() {
  if (!project) return;
  document.querySelector('#identity').textContent =
    `${project.aweme_id} · Lượt ${project.generation}`;
  renderSubs();
  cues.replaceChildren();
  const split = sourceSub();
  voiceHeading.textContent = split ? 'Giọng đọc' : 'Phụ đề & giọng đọc';
  if (!project.cues.length)
    cues.append(
      element(
        'p',
        split
          ? 'Không có câu giọng đọc trong project này.'
          : 'Không có câu phụ đề trong project này.',
      ),
    );
  for (const cue of project.cues) {
    const article = element('article', undefined, 'cue');
    article.dataset.cue = `cue-${cue.id}`;
    const title = element('h3', `Câu #${cue.id} `);
    title.append(
      element(
        'span',
        cue.mismatch ? '· Giọng chưa đồng bộ' : '· Đã đồng bộ',
        cue.mismatch ? 'state mismatch' : 'state',
      ),
    );
    article.append(title);
    const values = edits.get(cue.id) || {
      text: cue.text_vi,
      start_ms: cue.start_ms,
      end_ms: cue.end_ms,
    };
    const text = field(
      article,
      split ? 'Lời đọc' : 'Nội dung phụ đề',
      values.text,
      'textarea',
    );
    text.maxLength = 4000;
    const timing = element('div', undefined, 'timing');
    article.append(timing);
    const start = field(timing, 'Bắt đầu (ms)', values.start_ms, 'number');
    const end = field(timing, 'Kết thúc (ms)', values.end_ms, 'number');
    for (const input of [text, start, end])
      input.addEventListener('input', () => {
        edits.set(cue.id, {
          text: text.value,
          start_ms: Number(start.value),
          end_ms: Number(end.value),
        });
        save.textContent = split ? 'Lưu lời đọc *' : 'Lưu phụ đề *';
        persistDrafts();
        updateBatch();
      });
    article.append(
      element(
        'p',
        `Giọng đang phát: ${cue.spoken_text || '(trống)'}`,
        'spoken',
      ),
    );
    if (cue.reason) article.append(element('p', cue.reason, 'reason'));
    const actions = element('div', undefined, 'actions');
    const save = element(
      'button',
      split ? 'Lưu lời đọc' : 'Lưu phụ đề',
      'primary',
    );
    // A cue saved blank that still plays a clip offers to drop that voice from the mix.
    const removing = !cue.text_vi.trim();
    const voice = element('button', removing ? 'Xoá giọng' : 'Tạo lại giọng');
    save.disabled = busy;
    voice.disabled = busy || (removing && !cue.spoken_text);
    save.addEventListener('click', () =>
      action(async () => {
        if (!start.reportValidity() || !end.reportValidity()) return;
        const command = {
          expectedRevision: project.revision,
          headETag: project.headETag,
          text: text.value,
          start_ms: Number(start.value),
          end_ms: Number(end.value),
        };
        project = await api(`/api/cues/${cue.id}`, {
          method: 'PUT',
          body: JSON.stringify(command),
        });
        edits.delete(cue.id);
        persistDrafts();
        preview.src = `/preview?revision=${project.revision}`;
        const saved = split ? 'lời đọc' : 'phụ đề';
        message(
          project.cues.find((c) => c.id === cue.id)?.text_vi.trim()
            ? `Đã lưu ${saved}. Giọng cũ được giữ cho tới khi tạo lại giọng.`
            : `Đã lưu ${saved} trống. Giọng cũ vẫn phát cho tới khi bấm "Xoá giọng".`,
        );
      }),
    );
    voice.addEventListener('click', () =>
      action(async () => {
        if (edits.has(cue.id))
          throw new Error(
            removing
              ? `Lưu ${split ? 'lời đọc' : 'phụ đề'} trống của câu này trước khi xoá giọng.`
              : `Lưu ${split ? 'lời đọc' : 'phụ đề'} của câu này trước khi tạo lại giọng.`,
          );
        if (localStorage.getItem(jobKey()))
          throw new Error(
            'Đang có yêu cầu tạo giọng. Chờ kết quả hoặc tải bản mới để tiếp tục theo dõi.',
          );
        const command = {
          requestId: crypto.randomUUID(),
          cueId: cue.id,
          baseRevision: project.revision,
        };
        // Retain the exact command before dispatch, including when the response is lost.
        localStorage.setItem(jobKey(), JSON.stringify(command));
        await submit(command);
      }),
    );
    actions.append(save, voice);
    article.append(actions);
    cues.append(article);
  }
  updateBatch();
}
function renderSubs() {
  subsSection.hidden = !sourceSub();
  subs.replaceChildren();
  if (!sourceSub()) return;
  if (!project.sub_cues.length) {
    subs.append(
      element(
        'p',
        'Video này không có phụ đề gốc nên không có phụ đề Việt.',
      ),
    );
    return;
  }
  const flagged = project.sub_cues.filter((c) => c.status !== 'translated');
  if (flagged.length)
    subs.append(
      element(
        'p',
        `${flagged.length} dòng cần xem lại. Chưa thể chuyển sang bước tiếp cho tới khi sửa xong.`,
        'reason flagged',
      ),
    );
  for (const line of project.sub_cues) {
    const article = element('article', undefined, 'cue');
    article.dataset.sub = `sub-${line.id}`;
    const title = element('h3', `Dòng #${line.id} `);
    title.append(
      element(
        'span',
        line.status === 'translated' ? '· Đã dịch' : '· Cần xem lại',
        line.status === 'translated' ? 'state' : 'state mismatch',
      ),
    );
    article.append(title);
    article.append(element('p', `Sub gốc: ${line.text_zh || '(trống)'}`, 'spoken'));
    const values = subEdits.get(line.id) || {
      text: line.text_vi,
      start_ms: line.start_ms,
      end_ms: line.end_ms,
    };
    const text = field(article, 'Phụ đề Việt', values.text, 'textarea');
    text.maxLength = 1000;
    const timing = element('div', undefined, 'timing');
    article.append(timing);
    const start = field(timing, 'Bắt đầu (ms)', values.start_ms, 'number');
    const end = field(timing, 'Kết thúc (ms)', values.end_ms, 'number');
    for (const input of [text, start, end])
      input.addEventListener('input', () => {
        subEdits.set(line.id, {
          text: text.value,
          start_ms: Number(start.value),
          end_ms: Number(end.value),
        });
        persistDrafts();
        updateBatch();
      });
    if (line.reason)
      article.append(
        element('p', `Cần xem lại: ${line.reason}`, 'reason flagged'),
      );
    subs.append(article);
  }
}
async function action(callback) {
  if (busy) return;
  busy = true;
  for (const button of cues.querySelectorAll('button')) button.disabled = true;
  batchButton.disabled = true;
  saveSubsButton.disabled = true;
  try {
    await callback();
  } catch (error) {
    message(error.message);
  } finally {
    busy = false;
    render();
  }
}
async function load() {
  project = await api('/api/project');
  restoreDrafts();
  render();
  preview.src = `/preview?revision=${project.revision}`;
  const pending = localStorage.getItem(jobKey());
  if (!pending) return;
  const job = JSON.parse(pending);
  // A batch is saved before it is sent: only its result is left to follow.
  if (job.batch) watch(job.requestId, job.label);
  else await submit(job);
}
async function submit(command) {
  try {
    await api('/api/revoice', {
      method: 'POST',
      body: JSON.stringify(command),
    });
  } catch (error) {
    if ([409, 422].includes(error.status)) localStorage.removeItem(jobKey());
    throw error;
  }
  watch(command.requestId, `câu #${command.cueId}`);
}
function watch(requestId, label) {
  message(`Đang tạo giọng ${label}. Bạn có thể tiếp tục sửa phụ đề.`);
  updateBatch();
  if (jobs.has(requestId)) return;
  async function poll() {
    try {
      const result = await api(`/api/jobs/${requestId}`);
      if (['running', 'accepted', 'reserved'].includes(result.status)) {
        jobs.set(requestId, setTimeout(poll, 1500));
        return;
      }
      jobs.delete(requestId);
      localStorage.removeItem(jobKey());
      const long = (result.overflowCues || []).map((id) => `#${id}`).join(', ');
      const kept = long
        ? ` Câu ${long}: giọng mới dài quá 1,15× nên vẫn giữ giọng cũ.`
        : '';
      if (result.status === 'completed') {
        await load();
        try {
          await api('/api/refresh', { method: 'POST', body: '{}' });
        } catch (error) {
          message(`Đã tạo giọng. Studio cần đồng bộ: ${error.message}`);
          return;
        }
        message(
          `Đã cập nhật giọng ${label} trong bản mix (câu trống thì đã bỏ giọng).${kept} Tải lại preview trong Studio để nghe.`,
        );
      } else
        message(
          result.status === 'conflict'
            ? 'Có bản chỉnh mới hơn. Giọng vừa tạo chưa được áp dụng. Tải bản mới và tạo lại nếu cần.'
            : long
              ? `Giọng mới dài quá 1,15×, chưa áp dụng.${kept} Phụ đề mới vẫn được lưu.`
              : 'Giọng mới chưa dùng được. Phụ đề mới và giọng cũ vẫn được giữ.',
        );
    } catch (error) {
      jobs.delete(requestId);
      // The server never received it: nothing to follow, nothing was saved.
      if (error.status === 422) {
        localStorage.removeItem(jobKey());
        message('Yêu cầu chưa tới máy chủ nên chưa có gì được lưu. Sửa lại rồi bấm gửi.');
        return;
      }
      message(
        `${error.message} Tải bản mới để tiếp tục theo dõi cùng yêu cầu.`,
      );
    } finally {
      updateBatch();
    }
  }
  jobs.set(requestId, setTimeout(poll, 1000));
}
// Saves the changed voice cues and subtitle lines as one revision; only voice cues whose
// voice no longer matches are then revoiced, and only those keep a job to follow.
async function commit(voiceChanges, subChanges) {
  if (localStorage.getItem(jobKey()))
    throw new Error('Đang có yêu cầu tạo giọng. Chờ kết quả rồi bấm tiếp.');
  if (!voiceChanges.length && !subChanges.length) return;
  const wrong = voiceChanges.find(
    (e) => !(e.start_ms >= 0 && e.end_ms > e.start_ms),
  );
  if (wrong)
    throw new Error(
      `Câu #${wrong.cueId}: thời gian bắt đầu phải nhỏ hơn kết thúc.`,
    );
  const wrongSub = subChanges.find(
    (e) => !(e.start_ms >= 0 && e.end_ms > e.start_ms),
  );
  if (wrongSub)
    throw new Error(
      `Dòng phụ đề #${wrongSub.subId}: thời gian bắt đầu phải nhỏ hơn kết thúc.`,
    );
  const requestId = crypto.randomUUID();
  const label = `${voiceChanges.length} câu đã sửa`;
  // Kept before dispatch, so a lost response is still followed after a reload.
  if (voiceChanges.length)
    localStorage.setItem(
      jobKey(),
      JSON.stringify({ batch: true, requestId, label }),
    );
  let result;
  try {
    result = await api('/api/revoice-batch', {
      method: 'POST',
      body: JSON.stringify({
        requestId,
        expectedRevision: project.revision,
        headETag: project.headETag,
        edits: voiceChanges,
        subEdits: subChanges,
      }),
    });
  } catch (error) {
    if ([409, 413, 422].includes(error.status))
      localStorage.removeItem(jobKey());
    throw error;
  }
  for (const edit of voiceChanges) edits.delete(edit.cueId);
  for (const edit of subChanges) subEdits.delete(edit.subId);
  persistDrafts();
  project = result.project;
  preview.src = `/preview?revision=${project.revision}`;
  const saved = [
    voiceChanges.length && `${voiceChanges.length} câu`,
    subChanges.length && `${subChanges.length} dòng phụ đề`,
  ]
    .filter(Boolean)
    .join(' và ');
  if (result.status !== 'accepted') {
    localStorage.removeItem(jobKey());
    message(
      voiceChanges.length
        ? `Đã lưu ${saved}. Không câu nào cần tạo lại giọng.`
        : `Đã lưu ${saved}. Giọng không đổi.`,
    );
    return;
  }
  watch(requestId, `${result.cueIds.length} câu đã sửa`);
}
batchButton.addEventListener('click', () =>
  action(() => commit(changedEdits(), changedSubEdits())),
);
saveSubsButton.addEventListener('click', () =>
  action(() => commit([], changedSubEdits())),
);
document.querySelector('#reload').addEventListener('click', () => action(load));
window.addEventListener('beforeunload', (event) => {
  if (edits.size || subEdits.size) {
    event.preventDefault();
    event.returnValue = '';
  }
});
(async () => {
  const grant = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  try {
    ({ csrf } = grant
      ? await api('/api/redeem', {
          method: 'POST',
          body: JSON.stringify({ grant }),
        })
      : await api('/api/session'));
    await load();
    if (!localStorage.getItem(jobKey()))
      message('Sẵn sàng duyệt. Mọi lần tạo giọng đều cần thao tác của bạn.');
  } catch (error) {
    message(error.message);
  }
})();
