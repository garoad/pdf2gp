import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { extractVectorScore } from './vector-score.mjs';
import { countNotes, formatNotation, overfilledMeasures } from './notation.mjs';
import { modelDirectory } from './ocr-models.mjs';

const pdfRoot = new URL('./', import.meta.resolve('pdfjs-dist/package.json'));

function instrumentFromFilename(filename) {
  if (/^\[D\]|(?:^|[\s_-])(?:드럼|drums?)(?:[\s_.-]|$)/iu.test(filename)) return 'drums';
  if (/^\[B\]|(?:^|[\s_-])(?:베이스|bass)(?:[\s_.-]|$)/iu.test(filename)) return 33;
  if (/^\[M\]|(?:^|[\s_-])(?:보컬|멜로디|vocals?|melody)(?:[\s_.-]|$)/iu.test(filename)) return 53;
  if (/^\[K\]|(?:^|[\s_-])(?:건반|피아노|keys|piano)(?:[\s_.-]|$)/iu.test(filename)) return 0;
  return 27;
}

function artistFromFilename(filename, title) {
  if (!title) return;
  const stem = basename(filename).replace(/\.pdf$/i, '').replace(/^\[[A-Z0-9]+\]\s*/i, '');
  const [credit, ...name] = stem.split(/\s+[-–—]\s+/u);
  if (name.length && name.join(' - ').toLowerCase() === title.trim().normalize('NFC').toLowerCase()) return credit.trim();
}

function artistFromScore(page, items, filename, title) {
  const viewport = page.getViewport({ scale: 1 });
  const words = items.filter(item => item.str?.trim()).map(item => {
    const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
    return { text: item.str.trim().normalize('NFC'), x, y, right: x + item.width, size: item.height };
  }).filter(word => word.y >= 0 && word.y <= viewport.height * 0.19).sort((a, b) => a.y - b.y);

  const rows = [];
  for (const word of words) {
    const row = rows.at(-1);
    if (!row || word.y - row[0].y > 1.5) rows.push([word]);
    else row.push(word);
  }
  const lines = rows.flatMap(row => {
    const grouped = [];
    for (const word of row.sort((a, b) => a.x - b.x)) {
      const previous = grouped.at(-1);
      if (!previous || word.x - previous.right > Math.max(8, word.size)) grouped.push({ ...word });
      else {
        previous.text += ` ${word.text}`;
        previous.right = Math.max(previous.right, word.right);
      }
    }
    return grouped;
  });

  const rightLines = lines.filter(line => line.x >= viewport.width * 0.72 && line.right >= viewport.width * 0.85);
  for (const { text } of lines) {
    const credit = /^(?:artist\s*[:：]|(?:performed|sung)\s+by\b|(?:노래|가창|연주)\s*[:：])\s*(.+)$/iu.exec(text);
    if (credit) return credit[1].trim();
  }
  for (const { text, size } of rightLines) {
    const credit = /^(.+?)\s+(?:노래|가창|연주)$/u.exec(text);
    if (credit && size <= 18) return credit[1].trim();
  }
  const filenameCredit = artistFromFilename(filename, title);
  if (filenameCredit) return filenameCredit;

  const lineBelow = above => rightLines.find(line => line.y - above.y >= 7 && line.y - above.y <= 20
    && Math.abs(line.right - above.right) <= 3);
  for (const line of rightLines) {
    if (/^vocals?\s*&\s*[\p{L}\d,. ]+$/iu.test(line.text)) {
      const credit = lineBelow(line)?.text;
      if (credit && /^[\p{L}][\p{L}\p{M}\d .&’'\-]*$/u.test(credit)) return credit;
    }
    if (/^\p{Script=Hangul}(?:\s*\p{Script=Hangul}){1,7}$/u.test(line.text)
        && /^\([\p{Script=Latin}][\p{Script=Latin}\p{M} .’'\-]*\)$/u.test(lineBelow(line)?.text ?? '')) {
      return line.text.replace(/\s+/g, '');
    }
  }
}

export async function analyzePdf(data, filename) {
  filename = filename.normalize('NFC');
  const instrument = instrumentFromFilename(filename);
  const loading = getDocument({
    data,
    fontExtraProperties: true,
    disableFontFace: true,
    cMapUrl: fileURLToPath(new URL('cmaps/', pdfRoot)),
    cMapPacked: true,
    standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', pdfRoot)),
    wasmUrl: fileURLToPath(new URL('wasm/', pdfRoot)),
    maxImageSize: 50_000_000,
  });
  try {
    const document = await loading.promise;
    if (document.numPages > 60) throw new Error('PDF는 파일당 60페이지까지 읽을 수 있습니다.');
    const pages = [];
    for (let i = 1; i <= document.numPages; i++) pages.push(await document.getPage(i));

    let result = await extractVectorScore(pages, { instrument });
    if (!result && existsSync(`${modelDirectory}ready`)) {
      const { extractOpticalScore } = await import('./optical-score.mjs');
      result = await extractOpticalScore(pages, { instrument });
    }
    const { items } = await pages[0].getTextContent({ disableNormalization: true });
    const warnings = [...(result?.warnings || [])];
    const parts = [...(result?.parts || [])];
    const combinesVocalAndKeys = instrument === 0 && items.some(item =>
      /^vocals?\s*&\s*(?:synth(?:esizer)?|keyboards?|piano)\b/i.test(item.str?.trim() || ''));
    if (combinesVocalAndKeys && parts.length && !parts.some(part => part.instrument === 53)) {
      const vocalScore = await extractVectorScore(pages, { instrument: 53 });
      const vocal = vocalScore?.parts.find(part => part.measures.length === parts[0].measures.length);
      if (vocal) {
        parts.push(vocal);
        for (const warning of vocalScore.warnings || []) if (!warnings.includes(warning)) warnings.push(warning);
      }
    }
    const tracks = parts.map(part => {
      const measures = part.measures.map(measure => ({ ...measure, clef: measure.clef === 'percussion' ? 'neutral' : measure.clef }));
      const overfilled = overfilledMeasures(measures);
      const partWarnings = [...(part.warnings || [])];
      const issues = [...(part.issues || []), ...overfilled.map(bar => ({
        bar, kind: 'meter', message: '읽은 음가의 합계가 박자표보다 깁니다. 음가와 성부를 확인해 주세요.',
      }))].sort((a, b) => a.bar - b.bar);
      if (overfilled.length) partWarnings.push(`박자 합계가 넘는 마디를 확인해 주세요 (${overfilled.slice(0, 8).join(', ')}마디${overfilled.length > 8 ? ' 외' : ''}).`);
      return {
        name: part.name,
        instrument: part.instrument ?? instrument,
        measures: measures.length,
        noteCount: countNotes(measures),
        notation: formatNotation(measures),
        warnings: partWarnings,
        issues,
        lyrics: part.lyrics || '',
        tuning: part.tuning,
        capo: part.capo,
        ...(part.alternateMeasures?.length && { alternateNotation: part.alternateMeasures.map(({ index, measure }) => ({
          index, notation: formatNotation([measure]),
        })) }),
      };
    });
    if (!tracks.length && !warnings.length) {
      warnings.push('이 PDF에서 음표를 읽지 못했습니다. 음표를 직접 입력하거나 OCR 모델을 설치한 뒤 다시 읽어 주세요.');
    }
    const title = result?.title || basename(filename).replace(/\.pdf$/i, '').replace(/^\[[A-Z0-9]+\]\s*/i, '');
    const credit = artistFromScore(pages[0], items, filename, result?.title);
    const artist = credit && credit.length <= 200 ? credit : undefined;
    let guideMelody;
    const guitarTracks = tracks.filter(track => track.instrument >= 24 && track.instrument <= 31 && track.tuning?.length);
    if (guitarTracks.length) {
      const measured = await extractVectorScore(pages, { instrument: 53 });
      const reference = measured?.parts.find(part => part.measures.length === guitarTracks[0].measures);
      if (reference) {
        const capos = new Set(guitarTracks.map(track => track.capo ?? 0));
        guideMelody = {
          notation: formatNotation(reference.measures), measures: reference.measures.length,
          capo: capos.size === 1 ? capos.values().next().value : 0,
        };
      }
    }
    return {
      title, artist, tempo: result?.tempo, pages: document.numPages, tracks, warnings, guideMelody,
      ...(result?.repeatSections?.length && { repeatSections: result.repeatSections }),
    };
  } catch (error) {
    if (error.name === 'InvalidPDFException') throw new Error('손상되었거나 지원하지 않는 PDF입니다.');
    if (error.name === 'PasswordException') throw new Error('암호가 걸린 PDF입니다. 잠금을 해제하고 다시 올려 주세요.');
    throw error;
  } finally {
    await loading.destroy();
  }
}
