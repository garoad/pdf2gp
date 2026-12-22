import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { basename, join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { importer, model } from '@coderline/alphatab/core';
import { midiOfPitch, resolveTab } from 'homr-web';
import { colorImageFromRgba, loadOpenCv, memoryCache, ModelStore, recognizePage, startRuntime } from 'homr-web/internal';
import { modelDirectory } from './ocr-models.mjs';

const require = createRequire(import.meta.url);
const opticalNames = { whole: 1, half: 2, quarter: 4, eighth: 8, '16th': 16, '32nd': 32 };
const clefs = new Map([
  [model.Clef.G2, 'treble'], [model.Clef.F4, 'bass'], [model.Clef.C3, 'alto'],
  [model.Clef.C4, 'tenor'], [model.Clef.Neutral, 'neutral'],
]);
const graceTypes = new Map([[model.GraceType.BeforeBeat, 'before'], [model.GraceType.OnBeat, 'on']]);
const slideTypes = new Map([[model.SlideOutType.Legato, 'legato'], [model.SlideOutType.Shift, 'shift']]);

async function renderPage(page) {
  const size = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: 2400 / Math.max(size.width, size.height) });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const context = canvas.getContext('2d');
  await page.render({ canvas, canvasContext: context, viewport, background: '#fff' }).promise;
  const rgba = context.getImageData(0, 0, canvas.width, canvas.height).data;
  const { items } = await page.getTextContent({ disableNormalization: true });
  const textLayer = items.filter(item => item.str?.trim()).map(item => {
    const [, , c, d, x, y] = item.transform;
    const [x0, y1] = viewport.convertToViewportPoint(x, y);
    const [x1, y0] = viewport.convertToViewportPoint(x + item.width, y + Math.hypot(c, d));
    return {
      text: item.str, x0: Math.min(x0, x1) / viewport.width, x1: Math.max(x0, x1) / viewport.width,
      y0: Math.min(y0, y1) / viewport.height, y1: Math.max(y0, y1) / viewport.height,
    };
  });
  return { image: colorImageFromRgba(canvas.width, canvas.height, rgba), textLayer };
}

function readScore(musicXml, instrument, firstPage) {
  const score = importer.ScoreLoader.loadScoreFromBytes(new TextEncoder().encode(musicXml));
  const parts = score.tracks.flatMap(track => track.staves.map(staff => {
    const measures = staff.bars.map(bar => {
      const master = score.masterBars[bar.index];
      const voices = bar.voices.slice(0, 4).map(voice => voice.beats.filter(beat =>
        !beat.isEmpty && (beat.graceType === model.GraceType.None || graceTypes.has(beat.graceType))).map(beat => {
        const notes = beat.notes.flatMap(note => {
          const pitch = note.isPercussion
            ? track.percussionArticulations[note.percussionArticulation]?.outputMidiNumber : note.realValue;
          return Number.isInteger(pitch) && pitch >= 0 && pitch <= 127 ? [{ pitch, slide: slideTypes.get(note.slideOutType) }] : [];
        });
        const event = { duration: Math.max(1, beat.duration), dots: Math.min(2, beat.dots), pitches: notes.map(note => note.pitch) };
        const chord = beat.chord?.name.trim().replace(/[\r\n]+/g, ' ');
        if (chord) event.chord = chord;
        const lyrics = beat.lyrics?.slice(0, 5);
        if (lyrics?.some(Boolean)) event.lyrics = lyrics;
        const grace = graceTypes.get(beat.graceType);
        if (grace) event.grace = grace;
        const pitchSlides = notes.filter(note => note.slide);
        if (pitchSlides.length) event.pitchSlides = pitchSlides;
        if (beat.tupletNumerator > 1 && beat.tupletDenominator > 0) {
          event.tupletNumerator = beat.tupletNumerator;
          event.tupletDenominator = beat.tupletDenominator;
        }
        return event;
      }));
      return {
        beats: master.timeSignatureNumerator, beatType: master.timeSignatureDenominator,
        clef: clefs.get(bar.clef), keySignature: bar.keySignature,
        repeatStart: master.isRepeatStart, repeatEnd: master.repeatCount,
        pickup: firstPage && bar.index === 0 && master.isAnacrusis,
        events: voices[0] || [], ...(voices.length > 1 && { voices }),
      };
    });
    const program = staff.isPercussion ? 'drums' : instrument === 'drums' ? 0 : instrument;
    return { measures, instrument: program };
  }));
  return { parts, title: score.title || undefined };
}

function readTab(tabs, instrument) {
  const lineCount = tabs[0]?.lines;
  if (!lineCount || tabs.some(tab => tab.lines !== lineCount)) return null;
  const guitar = lineCount === 6;
  const bass = lineCount === 4 && instrument >= 32 && instrument <= 39;
  const overrides = {};
  if (guitar || bass) {
    // The resolver's four-string single-course layout is also suitable for bass tuning.
    overrides.instrument = guitar ? 'guitar' : 'tenorBanjo';
    if (!tabs.some(tab => tab.tuning?.status === 'read')) {
      overrides.tuning = guitar ? ['E4', 'B3', 'G3', 'D3', 'A2', 'E2'] : ['G2', 'D2', 'A1', 'E1'];
    }
  }
  if (!tabs.some(tab => tab.timeSignature)) overrides.meter = { num: 4, den: 4 };
  const resolved = resolveTab(tabs, overrides);
  if (!resolved.ok) return null;

  const { tune } = resolved;
  const measures = tune.bars.map((bar, index) => {
    const events = [];
    const append = (duration, notes = [], grace) => {
      const strings = notes.map(({ string, fret, techniques }) => {
        const note = { string, fret };
        if (techniques.includes('slide')) note.slide = grace ? 'legato' : 'shift';
        else if (techniques.includes('hammer-on') || techniques.includes('pull-off')) note.hammerPull = true;
        return note;
      });
      events.push({ duration: opticalNames[duration.value], dots: duration.dots, pitches: [],
        ...(strings.length && { strings }), ...(grace && { grace }) });
    };
    for (let i = 0; i <= bar.events.length; i++) {
      for (const missed of bar.unread || []) if (missed.before === i) append(missed.duration);
      const event = bar.events[i];
      if (event) {
        for (const notes of event.graces) append({ value: '16th', dots: 0 }, notes, 'before');
        append(event.duration, event.notes);
      }
    }
    return {
      beats: tune.meter.num, beatType: tune.meter.den, clef: bass ? 'bass' : 'treble', events,
      repeatStart: bar.repeatStart, repeatEnd: bar.repeatEnd ? 2 : undefined, pickup: index === 0 && bar.pickup,
    };
  });
  const warnings = [];
  if (overrides.tuning) warnings.push('조율 표기가 없어 표준 튜닝을 적용했습니다.');
  if (overrides.meter) warnings.push('박자 표기가 인식되지 않아 4/4를 적용했습니다.');
  if (tune.bars.some(bar => bar.unread?.length)) warnings.push('프렛을 읽지 못한 음표는 쉼표로 표시했습니다.');
  return {
    measures, capo: tune.capo, tuning: tune.tuning.names.map(midiOfPitch).reverse(), warnings,
    instrument: bass ? 33 : (instrument >= 24 && instrument <= 31 ? instrument : 27),
  };
}

export async function extractOpticalScore(pages, { instrument }) {
  const warnings = ['이미지에서 악보를 인식했습니다. 음표와 박자를 원본과 대조해 주세요.'];
  const tabs = [];
  const parts = [];
  let title;
  const runtime = await startRuntime({ maxBackend: 'wasm-threads', numThreads: Math.min(4, availableParallelism()) });
  const cv = await loadOpenCv(async () => ({ module: require('@techstark/opencv-js') }));
  const store = new ModelStore({
    baseUrl: 'file:///models/', cache: memoryCache(), runtime,
    fetchBytes: ({ url }) => readFile(join(modelDirectory, basename(url))),
  });
  const engine = { backend: runtime.backend, cv, open: (role, batch) => store.open(role, batch === undefined ? {} : { batch }) };
  try {
    for (const [index, page] of pages.entries()) {
      const { image, textLayer } = await renderPage(page);
      const result = await recognizePage(image, engine, { textLayer, ocr: false, signal: AbortSignal.timeout(180_000) });
      if (result.error === 'tablature_only') {
        tabs.push(...result.tablature);
        continue;
      }
      if (!result.ok) {
        const reason = result.error === 'engine_missing' ? 'OCR 모델을 불러오지 못했습니다.' : '음표를 인식하지 못했습니다.';
        return { parts: [], warnings: [`${index + 1}페이지. ${reason}`] };
      }
      const read = readScore(result.musicXml, instrument, index === 0);
      if (!read.parts.length || (parts.length && parts.length !== read.parts.length)) {
        return { parts: [], warnings: [`${index + 1}페이지에서 파트 구성을 확인할 수 없습니다. 페이지를 나누어 읽어 주세요.`] };
      }
      if (result.tablature?.length && !warnings.includes('오선보와 함께 인쇄된 타브는 오선보 음높이로 읽었습니다.')) {
        warnings.push('오선보와 함께 인쇄된 타브는 오선보 음높이로 읽었습니다.');
      }
      title ||= read.title;
      for (const [i, part] of read.parts.entries()) {
        if (parts[i]) parts[i].measures.push(...part.measures);
        else parts[i] = part;
      }
    }
    if (tabs.length && parts.length) return { parts: [], warnings: ['오선보만 있는 페이지와 타브만 있는 페이지를 나누어 읽어 주세요.'] };
    if (tabs.length) {
      const part = readTab(tabs, instrument);
      if (!part) return { parts: [], warnings: ['타브의 박자 또는 조율을 확인할 수 없습니다. 음표를 직접 입력해 주세요.'] };
      parts.push(part);
    }
    if (instrument === 'drums' && parts.some(part => part.instrument !== 'drums')) {
      warnings.push('이미지에서 드럼 악기 배치를 확인할 수 없어 인식된 음을 건반 파트로 표시했습니다.');
    }
    return { title, parts, warnings };
  } finally {
    await store.close();
  }
}
