const maxFileSize = 20 * 1024 * 1024;
const defaultInstrument = 27;
const originalScoreExtension = /\.(?:musicxml|xml|mxl|gp|gpx|gp[345])$/iu;

const instrumentGroups = [
  ["기타", [[24, "클래식 기타"], [25, "스틸 스트링 기타"], [26, "재즈 기타"], [27, "일렉 기타 (클린)"], [29, "일렉 기타 (오버드라이브)"], [30, "일렉 기타 (디스토션)"]]],
  ["베이스", [[32, "어쿠스틱 베이스"], [33, "일렉 베이스 (핑거)"], [34, "일렉 베이스 (피크)"], [38, "신스 베이스"]]],
  ["건반", [[0, "피아노"], [4, "일렉트릭 피아노"], [16, "오르간"], [81, "신스 리드"]]],
  ["기타 악기", [[40, "바이올린"], [48, "스트링 앙상블"], [53, "보컬"], [56, "트럼펫"], [65, "알토 색소폰"], [73, "플루트"], ["drums", "드럼"]]],
];

const ui = {
  form: document.querySelector("#project-form"),
  title: document.querySelector("#project-title"),
  artist: document.querySelector("#project-artist"),
  tempo: document.querySelector("#project-tempo"),
  fileInput: document.querySelector("#score-files"),
  pickFiles: document.querySelector("#pick-files"),
  dropzone: document.querySelector("#dropzone"),
  addManual: document.querySelector("#add-manual"),
  partList: document.querySelector("#part-list"),
  partCount: document.querySelector("#part-count"),
  partTemplate: document.querySelector("#part-template"),
  importError: document.querySelector("#import-error"),
  importStatus: document.querySelector("#import-status"),
  exportButton: document.querySelector("#export-button"),
  exportLabel: document.querySelector("#export-label"),
  exportHint: document.querySelector("#export-hint"),
  syncStatus: document.querySelector("#sync-status"),
  alignment: document.querySelector("#part-alignment"),
  exportError: document.querySelector("#export-error"),
  guide: document.querySelector("#notation-guide"),
};

const project = {
  parts: [],
  analysisQueue: Promise.resolve(),
  alignmentRequest: null,
  alignmentWarnings: [],
  concertKeys: null,
  editedTitle: false,
  editedArtist: false,
  editedTempo: false,
  importedTitle: false,
  pdfTempo: null,
  exporting: false,
  downloaded: false,
};

function setMessage(element, message) {
  element.textContent = message;
  element.hidden = !message;
}

function instrumentValue(value) {
  if (value === "drums") return value;
  if (Number.isInteger(value) && value >= 0 && value < 128) return value;
  return null;
}

function inferFileDetails(filename) {
  const stem = filename.normalize("NFC").replace(/\.pdf$/i, "");
  const prefix = stem.match(/^\[([^\]]+)\]\s*/u);
  const name = stem.slice(prefix?.[0].length ?? 0);
  const prefixedTrack = {
    G1: ["기타 1", 27], G2: ["기타 2", 27], M: ["멜로디", 53],
    B: ["베이스", 33], D: ["드럼", "drums"], K: ["건반", 0],
  }[prefix?.[1].toUpperCase()];
  const trackSuffix = name.match(/(?:^|[\s_-])(기타\s*[\d]*|베이스|드럼|건반|guitar\s*\d*|bass|drums?|keys?)$/iu);
  const partLabel = trackSuffix?.[1];
  let title = name.slice(0, trackSuffix?.index ?? name.length).replaceAll("_", " ").trim();
  if (prefix) title = title.split(" - ").at(-1);
  if (prefixedTrack) return { name: prefixedTrack[0], instrument: prefixedTrack[1], title, hasPartLabel: true };

  let instrument = defaultInstrument;
  if (/^(베이스|bass)$/iu.test(partLabel)) instrument = 33;
  if (/^(드럼|drums?)$/iu.test(partLabel)) instrument = "drums";
  if (/^(건반|keys?)$/iu.test(partLabel)) instrument = 0;
  return { name: partLabel ?? name, instrument, title, hasPartLabel: Boolean(partLabel) };
}

function fileKind(file) {
  if (originalScoreExtension.test(file.name)) return "original";
  if (/\.pdf$/iu.test(file.name) || file.type === "application/pdf") return "pdf";
  return null;
}

function initialFileDetails(file, kind) {
  if (kind === "pdf") return inferFileDetails(file.name);
  const title = file.name.normalize("NFC").replace(originalScoreExtension, "").trim();
  return { title, name: title, instrument: null };
}

function populateInstruments(select) {
  for (const [label, items] of instrumentGroups) {
    const group = document.createElement("optgroup");
    group.label = label;
    for (const [value, name] of items) group.append(new Option(name, value));
    select.append(group);
  }
}

function displayInstrument(part) {
  const select = part.controls.instrument;
  const value = part.instrument == null ? "" : String(part.instrument);
  if (!Array.from(select.options).some(option => option.value === value)) {
    select.add(new Option(value ? `MIDI 프로그램 ${value}` : "원본 악기", value));
  }
  select.value = value;
}

function createPart({ name, instrument, file = null, sourceIndex = 0, discoverTracks = false }) {
  const element = ui.partTemplate.content.firstElementChild.cloneNode(true);
  const controls = Object.fromEntries([
    "title", "source", "up", "down", "remove", "state", "metrics", "analyze", "warnings",
    "review", "review-summary", "issues",
    "editor", "editor-summary", "original-hint", "name", "instrument", "notation", "notation-field", "apply", "lyrics", "lyrics-field", "timed-lyrics",
  ].map(key => [key, element.querySelector(`.part-${key}`)]));
  const part = {
    name, instrument, file, kind: file ? fileKind(file) : null, sourceIndex, discoverTracks, element, controls,
    sourceReference: null,
    notation: "", lyrics: "", measureCount: 0, hasTimedLyrics: false, tuning: null, capo: null, analysis: null, aligned: null, error: "",
    editedName: false, editedInstrument: false, editedNotation: false, editedLyrics: false,
    status: file ? "queued" : "manual",
  };

  populateInstruments(controls.instrument);
  displayInstrument(part);
  controls.name.value = part.name;
  controls.source.textContent = file ? file.name.normalize("NFC") : "직접 입력";
  controls.analyze.hidden = !file;
  controls.editor.open = !file;
  if (part.kind === "original") {
    controls.analyze.textContent = "파일 다시 읽기";
    controls["editor-summary"].textContent = "파트 이름 편집";
    controls["notation-field"].hidden = true;
    controls["original-hint"].hidden = false;
    controls.instrument.disabled = true;
  }
  updatePartHeading(part);
  updatePartStatus(part);

  controls.name.addEventListener("input", () => {
    part.name = controls.name.value;
    part.editedName = true;
    updatePartHeading(part);
    markUpdated();
  });
  controls.instrument.addEventListener("change", () => {
    const value = controls.instrument.value;
    part.instrument = value === "drums" ? value : Number(value);
    part.editedInstrument = true;
    markUpdated();
  });
  controls.notation.addEventListener("input", () => {
    const beganEditing = !part.editedNotation;
    setPartNotation(part, controls.notation.value);
    part.editedNotation = true;
    updatePartStatus(part);
    markUpdated();
    if (beganEditing && part.analysis && project.alignmentRequest) void synchronizeParts();
  });
  controls.lyrics.addEventListener("input", () => {
    part.lyrics = controls.lyrics.value;
    part.editedLyrics = true;
    updatePartStatus(part);
    markUpdated();
  });
  controls.up.addEventListener("click", () => movePart(part, -1));
  controls.down.addEventListener("click", () => movePart(part, 1));
  controls.remove.addEventListener("click", () => removePart(part));
  controls.analyze.addEventListener("click", () => queueAnalysis(part));
  controls.apply.addEventListener("click", () => {
    applyDetectedText(part, true);
    updatePartStatus(part);
    markUpdated();
    void synchronizeParts();
    part.controls.notation.focus();
  });
  return part;
}

function insertPart(part, index = project.parts.length) {
  ui.partList.insertBefore(part.element, project.parts[index]?.element ?? null);
  project.parts.splice(index, 0, part);
  updatePartPositions();
  markUpdated();
}

function movePart(part, offset) {
  const index = project.parts.indexOf(part);
  const target = project.parts[index + offset];
  if (!target) return;
  const focused = document.activeElement;
  ui.partList.insertBefore(part.element, offset < 0 ? target.element : target.element.nextSibling);
  project.parts[index] = target;
  project.parts[index + offset] = part;
  updatePartPositions();
  if (focused === part.controls.up || focused === part.controls.down) {
    (focused.disabled ? part.controls[offset < 0 ? "down" : "up"] : focused).focus();
  }
  ui.importStatus.textContent = `${displayName(part)} 파트를 ${index + offset + 1}번째로 옮겼습니다.`;
  markUpdated();
}

function removePart(part) {
  const index = project.parts.indexOf(part);
  project.parts.splice(index, 1);
  part.element.remove();
  updatePartPositions();
  (project.parts[index]?.controls.remove ?? project.parts[index - 1]?.controls.remove ?? ui.addManual).focus();
  ui.importStatus.textContent = `${displayName(part)} 파트를 삭제했습니다.`;
  markUpdated();
  void synchronizeParts();
}

function updatePartPositions() {
  for (const [index, part] of project.parts.entries()) {
    part.controls.up.disabled = index === 0;
    part.controls.down.disabled = index === project.parts.length - 1;
  }
  ui.partCount.textContent = `${project.parts.length}개`;
  ui.dropzone.classList.toggle("has-parts", project.parts.length > 0);
}

function displayName(part) {
  return part.name.trim() || "이름 없는 파트";
}

function updatePartHeading(part) {
  const name = displayName(part);
  part.controls.title.textContent = name;
  part.controls.up.setAttribute("aria-label", `${name} 파트를 위로 이동`);
  part.controls.down.setAttribute("aria-label", `${name} 파트를 아래로 이동`);
  part.controls.remove.setAttribute("aria-label", `${name} 파트 삭제`);
  part.controls.analyze.setAttribute("aria-label", `${name} 파트 ${part.controls.analyze.textContent}`);
}

function analysisPending(part) {
  return part.status === "queued" || part.status === "working";
}

function setPartNotation(part, notation) {
  part.notation = notation;
  part.hasTimedLyrics = false;
  const music = notation.replace(/\{\s*(lyric[2-5]?|chord(?:At)?)\s*:(?:"(?:[^"\\\r\n]|\\.)*"|[^"{}\r\n])*\}/gu, (_, field) => {
    if (field.startsWith("lyric")) part.hasTimedLyrics = true;
    return "";
  });
  part.measureCount = music.split(/[|\r\n]+/u).filter(bar => bar.trim()).length;
}

function updatePartStatus(part) {
  const { state, metrics, analyze, apply } = part.controls;
  const isOriginal = part.kind === "original";
  const hasScore = Boolean(part.sourceReference || part.notation.trim());
  const formatLabel = isOriginal ? "악보" : "PDF";
  const warnings = part.analysis?.warnings ?? [];
  const issues = part.analysis?.issues ?? [];
  const detected = part.aligned ?? part.analysis;
  let label = isOriginal ? "파일 읽기 필요" : "음표 입력 필요";
  let tone = "warning";
  if (analysisPending(part)) {
    label = part.status === "working" ? `${formatLabel} 읽는 중` : "읽기 대기";
    tone = "pending";
  } else if (part.error) {
    label = `${formatLabel} 읽기 실패`;
  } else if (hasScore && (warnings.length || issues.length) && !part.editedNotation) {
    label = "악보 확인 필요";
  } else if (hasScore) {
    label = isOriginal ? "악보 불러옴" : part.editedNotation ? "직접 편집" : "음표 확인 가능";
    tone = "ready";
  }

  state.textContent = label;
  state.dataset.tone = tone;
  analyze.disabled = analysisPending(part);
  metrics.textContent = "";
  if (hasScore) {
    const measureCount = Array.isArray(detected?.measures) ? detected.measures.length : detected?.measures;
    const noteCount = detected?.noteCount;
    if ((isOriginal || part.notation === detected?.notation) && Number.isInteger(measureCount)) {
      metrics.textContent = `${measureCount}마디${Number.isInteger(noteCount) ? ` · 음표 ${noteCount}개` : ""}`;
    } else {
      metrics.textContent = `${part.measureCount}마디`;
    }
  }

  part.controls["lyrics-field"].hidden = isOriginal || part.hasTimedLyrics;
  part.controls["timed-lyrics"].hidden = !part.hasTimedLyrics;
  const differentNotation = part.editedNotation && detected?.notation && part.notation !== detected.notation;
  const differentLyrics = !part.hasTimedLyrics && part.editedLyrics && part.analysis?.lyrics && part.lyrics !== part.analysis.lyrics;
  apply.hidden = !(differentNotation || differentLyrics);
  if (differentNotation && differentLyrics) apply.textContent = "PDF에서 읽은 악보와 가사 적용";
  else if (differentNotation) apply.textContent = "PDF에서 읽은 악보 적용";
  else if (differentLyrics) apply.textContent = "PDF에서 읽은 가사 적용";
}

function updatePartWarnings(part) {
  const messages = part.error ? [part.error] : part.analysis?.warnings ?? [];
  part.controls.warnings.replaceChildren(...messages.map(message => {
    const item = document.createElement("li");
    item.textContent = message;
    return item;
  }));
  part.controls.warnings.hidden = !messages.length;
}

function showPartIssues(part) {
  const { review, issues: list } = part.controls;
  const issues = part.analysis.issues;
  const byMeasure = new Map();
  for (const { bar, message } of issues) {
    if (!byMeasure.has(bar)) byMeasure.set(bar, new Set());
    byMeasure.get(bar).add(message);
  }

  part.controls["review-summary"].textContent = `PDF 인식에서 확인할 마디 ${byMeasure.size}개`;
  list.replaceChildren(...[...byMeasure].sort(([a], [b]) => a - b).map(([bar, messages]) => {
    const item = document.createElement("li");
    const number = document.createElement("strong");
    number.textContent = `${bar}마디`;
    const reason = document.createElement("span");
    reason.textContent = [...messages].join(" · ");
    item.append(number, reason);
    return item;
  }));
  review.hidden = !byMeasure.size;
  review.open = issues.length > 0 && issues.length <= 3;
}

function addFiles(files) {
  const errors = [];
  let added = 0;
  for (const file of files) {
    const kind = fileKind(file);
    if (!kind) {
      errors.push(`${file.name} 파일은 PDF, MusicXML 또는 Guitar Pro 형식이어야 합니다.`);
      continue;
    }
    if (file.size > maxFileSize) {
      errors.push(`${file.name} 파일이 20 MB를 초과합니다.`);
      continue;
    }
    if (!file.size) {
      errors.push(`${file.name} 파일이 비어 있습니다.`);
      continue;
    }
    const details = initialFileDetails(file, kind);
    const part = createPart({ ...details, file, discoverTracks: true });
    if (!project.editedTitle && !ui.title.value) ui.title.value = details.title;
    insertPart(part);
    queueAnalysis(part);
    added++;
  }
  setMessage(ui.importError, errors.join(" "));
  if (added) ui.importStatus.textContent = `악보 파일 ${added}개를 읽기 대기열에 추가했습니다.`;
}

function encodePdf(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(reader.result.split(",", 2)[1]), { once: true });
    reader.addEventListener("error", () => reject(new Error("PDF 파일을 열 수 없습니다.")), { once: true });
    reader.readAsDataURL(file);
  });
}

function postJson(endpoint, value, signal) {
  return fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify(value),
    signal,
  });
}

async function readPdf(file) {
  const response = await postJson("/api/analyze", {
    filename: file.name.normalize("NFC"),
    data: await encodePdf(file),
  });
  if (!response.ok) throw await readError(response, "PDF를 읽지 못했습니다.");
  return response.json();
}

async function readOriginalScore(file) {
  const response = await fetch("/api/import", {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(file.name.normalize("NFC")) },
    body: file,
  });
  if (!response.ok) throw await readError(response, "악보 파일을 읽지 못했습니다.");
  const imported = await response.json();
  if (typeof imported?.sourceId !== "string" || !imported.sourceId || !Array.isArray(imported.tracks) || !imported.tracks.length ||
      imported.tracks.some(track => !Number.isInteger(track?.sourceTrackIndex) || track.sourceTrackIndex < 0)) {
    throw new Error("악보 파일에서 파트를 찾지 못했습니다.");
  }
  return imported;
}

function checkedSourceId(imported, indices) {
  const available = new Set(imported.tracks.map(track => track.sourceTrackIndex));
  if (indices.some(index => !available.has(index))) throw new Error("원본 파일에서 선택한 파트를 다시 찾지 못했습니다.");
  return imported.sourceId;
}

function replaceProjectSourceIds(replacements) {
  for (const part of project.parts) {
    const sourceId = replacements.get(part.sourceReference?.sourceId);
    if (sourceId) part.sourceReference = { ...part.sourceReference, sourceId };
  }
}

async function readError(response, message) {
  const details = await response.json().catch(() => null);
  const reason = details?.error ?? details?.message;
  return new Error(typeof reason === "string" && reason ? reason : `${message} (${response.status})`);
}

function trackAnalysis(analysis, track) {
  const warnings = [...new Set([analysis.warnings, track.warnings].flatMap(value =>
    Array.isArray(value) ? value.filter(message => typeof message === "string" && message.trim()) : [],
  ))];
  const issues = Array.isArray(track.issues) ? track.issues.filter(issue =>
    Number.isInteger(issue?.bar) && issue.bar > 0 && typeof issue.message === "string" && issue.message.trim(),
  ) : [];
  return { ...track, warnings, issues, sourceTitle: analysis.title, repeatSections: analysis.repeatSections, guideMelody: analysis.guideMelody };
}

function applyDetectedText(part, replace = false) {
  const { lyrics, tuning, capo } = part.analysis;
  const notation = (part.aligned ?? part.analysis).notation;
  const replaceLyrics = replace && !part.hasTimedLyrics;
  if ((!part.editedNotation && !replace) || (replace && typeof notation === "string" && notation.trim())) {
    setPartNotation(part, typeof notation === "string" ? notation : "");
    part.tuning = Array.isArray(tuning) ? tuning : null;
    part.capo = Number.isInteger(capo) && capo >= 0 && capo <= 24 ? capo : null;
    part.controls.notation.value = part.notation;
    part.editedNotation = false;
  }
  if (typeof lyrics === "string" && lyrics.length > 0 && (!part.editedLyrics || replaceLyrics)) {
    part.lyrics = lyrics;
    part.controls.lyrics.value = part.lyrics;
    part.editedLyrics = false;
  }
}

function applyAnalysis(part, analysis, track, tracks) {
  part.analysis = trackAnalysis(analysis, track);
  part.aligned = null;
  part.status = "done";
  part.error = "";
  if (!part.editedName) {
    const inferred = inferFileDetails(part.file.name);
    const readName = typeof track.name === "string" ? track.name.trim() : "";
    if (tracks.length === 1 && inferred.hasPartLabel) part.name = inferred.name;
    else if (readName && tracks.filter(other => typeof other.name === "string" && other.name.trim() === readName).length === 1) part.name = readName;
    else if (tracks.length > 1) part.name = `${readName || inferred.name} ${part.sourceIndex + 1}`;
    part.controls.name.value = part.name;
    updatePartHeading(part);
  }
  if (!part.editedInstrument) {
    part.instrument = instrumentValue(track.instrument) ?? part.instrument;
    displayInstrument(part);
  }
  applyDetectedText(part);
  updatePartStatus(part);
  updatePartWarnings(part);
  showPartIssues(part);
  if (!part.notation && project.parts.length === 1) part.controls.editor.open = true;
}

function applyOriginalTrack(part, analysis, track) {
  part.analysis = trackAnalysis(analysis, { ...track, measures: track.bars, issues: [] });
  part.analysis.sourceTempo = analysis.tempo;
  part.sourceReference = { sourceId: analysis.sourceId, sourceTrackIndex: track.sourceTrackIndex };
  part.measureCount = Number.isInteger(track.bars) ? track.bars : 0;
  part.status = "done";
  part.error = "";
  if (!part.editedName) {
    part.name = typeof track.name === "string" && track.name.trim() ? track.name.trim() : `파트 ${track.sourceTrackIndex + 1}`;
    part.controls.name.value = part.name;
    updatePartHeading(part);
  }
  part.instrument = instrumentValue(track.instrument);
  displayInstrument(part);
  updatePartStatus(part);
  updatePartWarnings(part);
}

function importMetadata(analysis, isOriginal) {
  if (!project.editedTitle && !project.importedTitle && typeof analysis.title === "string" && analysis.title.trim()) {
    ui.title.value = analysis.title;
    project.importedTitle = true;
  }
  if (!project.editedArtist && !ui.artist.value && typeof analysis.artist === "string" && analysis.artist.trim()) {
    ui.artist.value = analysis.artist.trim();
  }
  if (!isOriginal && project.pdfTempo === null && Number.isInteger(analysis.tempo) && analysis.tempo >= 20 && analysis.tempo <= 400) {
    project.pdfTempo = analysis.tempo;
  }
}

function queueAnalysis(part) {
  part.status = "queued";
  part.error = "";
  project.alignmentRequest?.abort();
  project.alignmentRequest = null;
  project.alignmentWarnings = [];
  updatePartStatus(part);
  updatePartWarnings(part);
  markUpdated();
  project.analysisQueue = project.analysisQueue.then(() => analyzePart(part));
}

async function analyzePart(part) {
  if (!project.parts.includes(part)) return;
  part.status = "working";
  updatePartStatus(part);
  updateExport();
  const isOriginal = part.kind === "original";
  const formatLabel = isOriginal ? "악보" : "PDF";
  try {
    const analysis = await (isOriginal ? readOriginalScore(part.file) : readPdf(part.file));
    if (!project.parts.includes(part)) return;
    const tracks = Array.isArray(analysis.tracks) && analysis.tracks.length ? analysis.tracks : [analysis];
    const track = part.sourceReference
      ? tracks.find(item => item.sourceTrackIndex === part.sourceReference.sourceTrackIndex)
      : tracks[part.sourceIndex];
    if (!track) throw new Error(`${formatLabel}에서 이 파트를 다시 찾지 못했습니다.`);
    if (part.sourceReference) {
      const { sourceId } = part.sourceReference;
      const indices = project.parts.filter(item => item.sourceReference?.sourceId === sourceId).map(item => item.sourceReference.sourceTrackIndex);
      replaceProjectSourceIds(new Map([[sourceId, checkedSourceId(analysis, indices)]]));
    }
    importMetadata(analysis, isOriginal);
    const applyTrack = isOriginal ? applyOriginalTrack : applyAnalysis;
    applyTrack(part, analysis, track, tracks);
    if (part.discoverTracks) {
      part.discoverTracks = false;
      const firstIndex = project.parts.indexOf(part);
      for (const [index, detected] of tracks.slice(1).entries()) {
        const extra = createPart({ ...initialFileDetails(part.file, part.kind), file: part.file, sourceIndex: index + 1 });
        insertPart(extra, firstIndex + index + 1);
        applyTrack(extra, analysis, detected, tracks);
      }
    }
    ui.importStatus.textContent = part.sourceReference || part.notation.trim()
      ? `${displayName(part)} 파트를 읽었습니다.`
      : `${displayName(part)} 파트에 음표를 입력해 주세요.`;
  } catch (error) {
    if (!project.parts.includes(part)) return;
    part.status = "error";
    part.error = error instanceof TypeError ? `서버에 연결하지 못했습니다. 연결을 확인하고 ${formatLabel}을 다시 읽어 주세요.` : error.message;
    updatePartStatus(part);
    updatePartWarnings(part);
    if (!isOriginal && !part.notation) part.controls.editor.open = true;
    ui.importStatus.textContent = `${displayName(part)} 파트 ${formatLabel} 읽기에 실패했습니다.`;
  }
  void synchronizeParts();
}

function applyAlignment(sources, result) {
  const aligned = new Map((result?.parts ?? []).map(item => [sources[item.index], item]));
  for (const part of project.parts) {
    const next = aligned.get(part) ?? null;
    if (!next && !part.aligned) continue;
    part.aligned = next;
    if (!part.editedNotation) {
      const notation = (next ?? part.analysis).notation;
      setPartNotation(part, notation);
      part.controls.notation.value = notation;
    }
    updatePartStatus(part);
  }
  project.concertKeys = result?.concertKeys ?? null;
  project.alignmentWarnings = result?.warnings ?? [];
  updateExport();
}

async function synchronizeParts() {
  project.alignmentRequest?.abort();
  project.alignmentRequest = null;
  if (project.parts.some(analysisPending)) {
    updateExport();
    return;
  }

  const sources = project.parts.filter(part => part.analysis?.notation && !part.editedNotation);
  const guidesByFile = new Map();
  for (const part of project.parts) {
    const { guideMelody, sourceTitle: title, measures } = part.analysis ?? {};
    if (guideMelody && part.measureCount === measures) guidesByFile.set(part.file, { ...guideMelody, title });
  }
  const parts = sources.map(part => {
    const { sourceTitle: title, instrument, notation, repeatSections, alternateNotation } = part.analysis;
    return { title, instrument, notation, repeatSections, alternateNotation };
  });
  if (!guidesByFile.size || !parts.some(part => part.repeatSections?.length)) {
    applyAlignment([], null);
    return;
  }

  const request = new AbortController();
  project.alignmentRequest = request;
  project.alignmentWarnings = [];
  updateExport();
  try {
    const response = await postJson("/api/align", { parts, guides: [...guidesByFile.values()] }, request.signal);
    if (!response.ok) throw await readError(response, "반복 구간을 맞추지 못했습니다.");
    const result = await response.json();
    if (project.alignmentRequest === request) applyAlignment(sources, result);
  } catch (error) {
    if (project.alignmentRequest !== request) return;
    const message = error instanceof TypeError ? "반복 구간을 맞추지 못했습니다. PDF를 다시 읽어 주세요." : error.message;
    applyAlignment([], { warnings: [message] });
  } finally {
    if (project.alignmentRequest === request) {
      project.alignmentRequest = null;
      updateExport();
    }
  }
}

function markUpdated() {
  project.downloaded = false;
  setMessage(ui.exportError, "");
  updateExport();
}

function originalOpeningTempo() {
  for (const part of project.parts) {
    const tempo = part.sourceReference && part.analysis?.sourceTempo;
    if (Number.isFinite(tempo) && tempo > 0) return tempo;
  }
  return null;
}

function updateExport() {
  const pending = project.parts.some(analysisPending);
  const syncing = Boolean(project.alignmentRequest);
  const missingFiles = project.parts.filter(part => part.kind === "original" && !part.sourceReference).length;
  const missingNotes = project.parts.filter(part => part.kind !== "original" && !part.notation.trim()).length;
  const missing = missingFiles || missingNotes;
  const flagged = project.parts.filter(part => part.analysis?.issues?.length).length;
  const originalTempo = project.editedTempo ? null : originalOpeningTempo();
  ui.tempo.min = String(Math.min(20, originalTempo ?? 20));
  ui.tempo.max = String(Math.max(400, originalTempo ?? 400));
  ui.tempo.step = originalTempo === null || Number.isInteger(originalTempo) ? "1" : "any";
  if (!project.editedTempo) {
    ui.tempo.value = originalTempo ?? project.pdfTempo ?? 120;
  }
  ui.exportButton.disabled = project.exporting || pending || syncing || missing > 0 || !project.parts.length;
  ui.exportLabel.textContent = project.exporting ? "Guitar Pro 파일 만드는 중…" : "Guitar Pro 다운로드";

  let hint = "입력한 파트의 악보와 가사를 .gp 파일에 저장합니다.";
  if (project.exporting) hint = "파트별 악보를 합치고 있습니다.";
  else if (project.downloaded) hint = "다운로드를 시작했습니다.";
  else if (!project.parts.length) hint = "파트 악보를 추가하면 다운로드할 수 있어요.";
  else if (pending) hint = "악보 파일을 읽고 있습니다.";
  else if (syncing) hint = "인쇄된 반복 구간을 맞추고 있습니다.";
  else if (missingFiles) hint = "아직 읽지 못한 악보 파일을 다시 읽어 주세요.";
  else if (missingNotes) hint = `음표를 더 입력해야 하는 파트가 ${missingNotes}개 있습니다.`;
  else if (flagged) hint = `원본 PDF와 대조할 마디가 있는 파트가 ${flagged}개 있습니다.`;
  ui.exportHint.textContent = hint;

  const lengths = new Set(project.parts.map(part => part.measureCount).filter(Boolean));
  const alignment = !pending && !syncing && !missing && lengths.size > 1
    ? `파트별 마디 수가 다릅니다 (${[...lengths].sort((a, b) => a - b).join(", ")}마디). 시작 위치와 반복 구간을 확인해 주세요.`
    : "";
  const synchronized = project.parts.find(part => part.aligned);
  const success = !pending && !syncing && synchronized ? `인쇄된 반복을 펼쳐 ${synchronized.aligned.measures}마디에 맞췄습니다.` : "";
  setMessage(ui.syncStatus, success);
  setMessage(ui.alignment, [...project.alignmentWarnings, alignment].filter(Boolean).join(" "));
}

function filenameFromResponse(response, title) {
  const disposition = response.headers.get("Content-Disposition");
  const encoded = disposition?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded.trim());
    } catch {
      // Use the title if the header was percent-encoded incorrectly.
    }
  }
  const safeTitle = title.trim().replace(/[\\/:*?"<>|]/g, "-");
  return `${safeTitle || "합주보"}.gp`;
}

async function requestExport(payload, sourceFiles) {
  const response = await postJson("/api/export", payload);
  if (response.status !== 410 || !sourceFiles.size) return response;
  const details = await response.json().catch(() => null);
  if (!sourceFiles.has(details?.sourceId)) throw new Error(details?.error || "원본 악보를 다시 불러올 수 없습니다.");

  // A restarted server may have lost every reference in this export.
  ui.exportHint.textContent = "원본 악보를 다시 불러오고 있습니다.";
  const replacements = new Map();
  for (const [sourceId, file] of sourceFiles) {
    const indices = payload.parts.filter(part => part.sourceId === sourceId).map(part => part.sourceTrackIndex);
    replacements.set(sourceId, checkedSourceId(await readOriginalScore(file), indices));
  }
  for (const part of payload.parts) {
    if (part.sourceId) part.sourceId = replacements.get(part.sourceId);
  }
  replaceProjectSourceIds(replacements);
  return postJson("/api/export", payload);
}

async function exportProject(event) {
  event.preventDefault();
  if (ui.exportButton.disabled) return;
  project.exporting = true;
  setMessage(ui.exportError, "");
  updateExport();

  const title = ui.title.value;
  try {
    const sourceFiles = new Map(project.parts.filter(part => part.sourceReference).map(part => [part.sourceReference.sourceId, part.file]));
    const sendTempo = project.editedTempo || !sourceFiles.size || (originalOpeningTempo() === null && project.pdfTempo !== null);
    const response = await requestExport({
      title,
      artist: ui.artist.value,
      ...(sendTempo && { tempo: ui.tempo.valueAsNumber }),
      ...(project.concertKeys?.length ? { concertKeys: project.concertKeys } : {}),
      parts: project.parts.map(({ name, sourceReference, instrument, notation, lyrics, hasTimedLyrics, tuning, capo }) => sourceReference
        ? { ...sourceReference, name }
        : { name, instrument, notation, lyrics: hasTimedLyrics ? "" : lyrics,
          ...(tuning ? { tuning } : {}), ...(capo !== null ? { capo } : {}),
        }),
    }, sourceFiles);
    if (!response.ok) throw await readError(response, "Guitar Pro 파일을 만들지 못했습니다.");

    const download = document.createElement("a");
    const url = URL.createObjectURL(await response.blob());
    download.href = url;
    download.download = filenameFromResponse(response, title);
    document.body.append(download);
    download.click();
    download.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    project.downloaded = true;
  } catch (error) {
    setMessage(ui.exportError, error instanceof TypeError ? "서버에 연결하지 못했습니다. 연결을 확인하고 다시 시도해 주세요." : error.message);
    ui.exportError.focus();
  } finally {
    project.exporting = false;
    updateExport();
  }
}

ui.pickFiles.addEventListener("click", () => ui.fileInput.click());
ui.fileInput.addEventListener("change", () => {
  addFiles(ui.fileInput.files);
  ui.fileInput.value = "";
});
ui.addManual.addEventListener("click", () => {
  const part = createPart({ name: `파트 ${project.parts.length + 1}`, instrument: defaultInstrument });
  insertPart(part);
  part.controls.name.focus();
});
ui.dropzone.addEventListener("dragover", event => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
  ui.dropzone.classList.add("is-dragging");
});
ui.dropzone.addEventListener("dragleave", event => {
  if (!ui.dropzone.contains(event.relatedTarget)) ui.dropzone.classList.remove("is-dragging");
});
ui.dropzone.addEventListener("drop", event => {
  event.preventDefault();
  ui.dropzone.classList.remove("is-dragging");
  addFiles(event.dataTransfer.files);
});
ui.title.addEventListener("input", () => {
  project.editedTitle = true;
  markUpdated();
});
ui.tempo.addEventListener("input", () => {
  project.editedTempo = true;
  markUpdated();
});
ui.artist.addEventListener("input", () => {
  project.editedArtist = true;
  markUpdated();
});
ui.form.addEventListener("submit", exportProject);
document.querySelector(".guide-link").addEventListener("click", () => { ui.guide.open = true; });
if (location.hash === "#notation-guide") ui.guide.open = true;
