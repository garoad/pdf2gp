import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { importer, model } from '@coderline/alphatab/core';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { exportGuitarPro } from '../src/guitar-pro.mjs';
import { formatNotation, overfilledMeasures, parseNotation } from '../src/notation.mjs';

function trackLyricsIn(bytes) {
  const gpif = unzipSync(bytes)['Content/score.gpif'];
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(gpif);
  return [...xml.matchAll(/<Track id="\d+">([\s\S]*?)<\/Track>/gu)].map(([, track]) =>
    /<Lyrics\b[^>]*><Line><Text><!\[CDATA\[([\s\S]*?)\]\]><\/Text>/u.exec(track)?.[1],
  );
}

function zipDirectoryEntry(bytes, filename) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.byteLength - 22;
  assert.equal(view.getUint32(end, true), 0x06054b50);
  let position = view.getUint32(end + 16, true);
  const total = view.getUint16(end + 10, true);
  for (let index = 0; index < total; index++) {
    assert.equal(view.getUint32(position, true), 0x02014b50);
    const nameSize = view.getUint16(position + 28, true);
    const extraSize = view.getUint16(position + 30, true);
    const commentSize = view.getUint16(position + 32, true);
    const name = new TextDecoder().decode(bytes.subarray(position + 46, position + 46 + nameSize));
    if (name === filename) {
      return { method: view.getUint16(position + 10, true), attributes: view.getUint32(position + 38, true) };
    }
    position += 46 + nameSize + extraSize + commentSize;
  }
  assert.fail(`Missing ZIP entry: ${filename}`);
}

test('stores complete UTF-8 lyrics on their respective tracks in the .gp archive', () => {
  const expected = [
    '  바람이 분다\n風が吹く\nمرحبا بالعالم\nHola, sen\u0303or 🎵  ',
    'Второй трек\nLa deuxième voix',
  ];
  const parts = expected.map((lyrics, index) => ({
    name: `보컬 ${index + 1}`,
    instrument: 53,
    lyrics,
    measures: parseNotation('C4/1'),
  }));
  const bytes = exportGuitarPro({ title: '합주보', artist: '백예린', tempo: 120, parts });
  assert.deepEqual(trackLyricsIn(bytes), expected);
});

test('preserves grace notes, slides, and pull-offs without extending the bar', () => {
  const notation = 'g3:9~/8 3:10/4 3:10^/4 3:8>/4 3:11/4\n3:10/1';
  const measures = parseNotation(notation);
  assert.equal(formatNotation(measures), notation);
  assert.deepEqual(overfilledMeasures(measures), []);
  const bytes = exportGuitarPro({ title: 'Tab techniques', parts: [{ name: 'Guitar', instrument: 27, measures }] });
  const score = importer.ScoreLoader.loadScoreFromBytes(bytes);
  const [grace, main, pullOff, shift, target] = score.tracks[0].staves[0].bars[0].voices[0].beats;
  assert.equal(grace.graceType, model.GraceType.BeforeBeat);
  assert.equal(grace.displayDuration, 0);
  assert.equal(grace.notes[0].slideOutType, model.SlideOutType.Legato);
  assert.equal(grace.notes[0].slideTarget, main.notes[0]);
  assert.equal(pullOff.notes[0].hammerPullDestination, shift.notes[0]);
  assert.equal(shift.notes[0].slideOutType, model.SlideOutType.Shift);
  assert.equal(shift.notes[0].slideTarget, target.notes[0]);
  assert.equal(score.masterBars[1].start, 3840);
});

test('keeps timed lyric gaps, verse rows and chord positions through .gp export', () => {
  const syllable = '한 글 | "風" ; }';
  const notation = `R/4{chord:"D♭/F"} C4/4{lyric:${JSON.stringify(syllable)}} D4/4 E4/4{lyric:"مرحبا"}{lyric2:"Привет"}`
    + '\n{chordAt:[0.5,"G7"]} R/1{chord:"F"}\n{chordAt:[0.5,"Am"]} C4/1{chord:"G"}';
  const measures = parseNotation(notation);
  assert.equal(formatNotation(measures), notation);
  const parts = [{ name: '보컬', instrument: 53, lyrics: '별도의 가사 원문', measures }];
  const bytes = exportGuitarPro({ title: '합주보', parts });
  const staff = importer.ScoreLoader.loadScoreFromBytes(bytes).tracks[0].staves[0];
  const first = staff.bars[0].voices[0].beats;
  assert.deepEqual(first.map(beat => beat.lyrics?.[0] || ''), ['', syllable, '', 'مرحبا']);
  assert.equal(first[3].lyrics[1], 'Привет');
  assert.equal(first[0].chord?.name, 'D♭/F');
  assert.equal(first[0].chord?.showDiagram, false);
  const chordChanges = staff.bars[1].voices.flatMap(voice => voice.beats).filter(beat => beat.chord)
    .map(beat => [beat.displayStart, beat.chord.name]);
  assert.deepEqual(chordChanges, [[0, 'F'], [1920, 'G7']]);
  assert.deepEqual(staff.bars[2].voices[0].beats.map(beat => [beat.notes.length, beat.duration]), [[1, 1]]);
  assert.ok(staff.bars[2].voices[1].beats.some(beat => beat.isRest && beat.displayStart === 1920 && beat.chord?.name === 'Am'));
});

test('writes native GP8 layout, lyric slots, chord properties, and archive folder metadata', () => {
  const parts = [
    { name: '보컬', instrument: 53, measures: parseNotation('C4/2{lyric:"우"}{lyric2:"린"}{chord:"G♭"} R/2{chord:"/G"}') },
    { name: 'Bass', instrument: 33, measures: parseNotation('E2/1') },
  ];
  for (const tracks of [parts, parts.slice(1)]) {
    const bytes = exportGuitarPro({ title: '합주', parts: tracks });
    const entries = unzipSync(bytes);
    const xml = new TextDecoder('utf-8', { fatal: true }).decode(entries['Content/score.gpif']);
    const content = zipDirectoryEntry(bytes, 'Content/');
    assert.equal(content.method, 0);
    assert.equal(content.attributes & 0x10, 0x10);
    assert.ok(/<MultiVoice>[01]<\/MultiVoice>/u.test(xml));
    assert.ok(/<ScoreSystemsDefaultLayout>\d+<\/ScoreSystemsDefaultLayout>/u.test(xml));
    assert.ok(/<Artist\s*\/>/u.test(xml));
    if (tracks.length === 1) continue;

    assert.ok(xml.includes('<Property name="ChordCollection">'));
    assert.ok(xml.includes('<Property name="ChordWorkingSet">'));
    assert.ok(/<Item id="\d+" name="\/G"><Chord><KeyNote step="G"[^>]*\/><BassNote step="G"/u.test(xml));
    const beats = [...xml.matchAll(/<Beat id="\d+">[\s\S]*?<\/Beat>/gu)];
    const lyrics = beats.map(([beat]) => /<Lyrics>([\s\S]*?)<\/Lyrics>/u.exec(beat)?.[1]).filter(Boolean);
    assert.equal(lyrics.length, 1);
    assert.equal([...lyrics[0].matchAll(/<Line(?=[\s/>])/gu)].length, 5);
  }
});

async function startServer(t) {
  const path = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
  const child = spawn(process.execPath, [path], {
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  t.after(async () => {
    child.kill();
    await closed;
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout, signal: t.signal });
  for await (const line of lines) {
    const url = /http:\/\/127\.0\.0\.1:\d+/u.exec(line)?.[0];
    if (url) return url;
  }
  assert.fail(`The server did not report its listening URL. ${stderr}`);
}

async function post(url, body, signal) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
    signal,
  });
  assert.equal(response.status, 200, response.ok ? undefined : await response.text());
  return response;
}

const musicXmlFixture = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <work><work-title>다국어 합주</work-title></work>
  <identification><creator type="composer">작곡가</creator></identification>
  <part-list><score-part id="P1"><part-name>歌声</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <barline location="left"><repeat direction="forward"/></barline>
      <direction><sound tempo="96"/></direction>
      <harmony><root><root-step>C</root-step></root><kind>major</kind></harmony>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>2</duration><type>half</type>
        <lyric number="1"><text>한글</text></lyric><lyric number="2"><text>風</text></lyric></note>
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>2</duration><type>half</type>
        <lyric number="1"><text>مرحبا 🎵</text></lyric></note>
    </measure>
    <measure number="2">
      <attributes><time><beats>3</beats><beat-type>4</beat-type></time></attributes>
      <direction><sound tempo="111"/></direction>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>3</duration><type>half</type><dot/></note>
      <barline location="right"><repeat direction="backward" times="2"/></barline>
    </measure>
    <measure number="3">
      <note><rest measure="yes"/><duration>3</duration></note>
    </measure>
  </part>
</score-partwise>`;

function uploadScore(url, name, data, signal) {
  return fetch(`${url}/api/import`, {
    method: 'POST', headers: { 'x-file-name': encodeURIComponent(name) }, body: data, signal,
  });
}

async function importScore(url, name, data, signal) {
  const response = await uploadScore(url, name, data, signal);
  assert.equal(response.status, 200, response.ok ? undefined : await response.text());
  const result = await response.json();
  assert.ok(result.sourceId);
  assert.equal(result.fileName, name);
  return result;
}

test('imports and merges MusicXML, Guitar Pro and transcribed parts without translating native tracks to notation text',
  { timeout: 15_000 }, async t => {
    const url = await startServer(t);
    const xml = await importScore(url, '가사.musicxml', musicXmlFixture, t.signal);
    assert.equal(xml.title, '다국어 합주');
    assert.deepEqual(xml.tracks.map(({ name, sourceTrackIndex, bars }) => [name, sourceTrackIndex, bars]), [['歌声', 0, 3]]);
    const mxl = zipSync({
      mimetype: [strToU8('application/vnd.recordare.musicxml'), { level: 0 }],
      'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="score.xml"/></rootfiles></container>'),
      'score.xml': strToU8(musicXmlFixture),
    });
    const compressed = await importScore(url, '압축.mxl', mxl, t.signal);
    assert.deepEqual(compressed.tracks.map(({ name, bars }) => [name, bars]), [['歌声', 3]]);

    const rawLyrics = '  기타 가사\n日本語\nمرحبا 🎵  ';
    const gp = exportGuitarPro({
      title: 'GP source', tempo: 96, parts: [
        { name: 'Guitar', instrument: 27, lyrics: rawLyrics,
          measures: parseNotation('[repeat] g3:9~/8 3:10/4 3:10^/4 3:8/4 3:11/4\n[3/4][repeat:2] 3:10/2.\nR/1') },
        { name: 'Harmony', instrument: 53, measures: parseNotation('[repeat] E4/1\n[3/4][repeat:2] F4/2.\nR/1') },
      ],
    });
    const native = await importScore(url, '기타.gp', gp, t.signal);
    assert.deepEqual(native.tracks.map(({ name, sourceTrackIndex, bars }) => [name, sourceTrackIndex, bars]),
      [['Guitar', 0, 3], ['Harmony', 1, 3]]);

    const parts = [
      { name: 'Harmony', sourceId: native.sourceId, sourceTrackIndex: 1 },
      { name: '멜로디', sourceId: compressed.sourceId, sourceTrackIndex: 0 },
      { name: '기타', sourceId: native.sourceId, sourceTrackIndex: 0 },
      { name: 'Bass', instrument: 33, notation: '[repeat] E2/1\n[3/4][repeat:2] E2/2.\nR/1' },
    ];
    const title = 'PDF · 다국어 합주';
    const response = await post(`${url}/api/export`, { title, artist: '아티스트', parts }, t.signal);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const merged = importer.ScoreLoader.loadScoreFromBytes(bytes);
    assert.equal(merged.title, title);
    assert.equal(merged.artist, '아티스트');
    assert.equal(merged.tempo, 96);
    assert.deepEqual(merged.tracks.map(track => track.name), ['Harmony', '멜로디', '기타', 'Bass']);
    assert.deepEqual(merged.masterBars.map(bar => bar.timeSignatureNumerator), [4, 3, 3]);
    assert.equal(merged.masterBars[0].isRepeatStart, true);
    assert.equal(merged.masterBars[1].repeatCount, 2);
    assert.deepEqual(merged.masterBars[1].tempoAutomations.map(tempo => tempo.value), [111]);
    const voices = merged.tracks.map(track => track.staves[0].bars[0].voices[0]);
    assert.equal(voices[1].beats[0].chord?.name, 'C');
    assert.deepEqual(voices[1].beats.map(beat => beat.lyrics?.slice(0, 2)), [['한글', '風'], ['مرحبا 🎵', '']]);
    const [grace, main, hammer, target] = voices[2].beats;
    assert.equal(grace.graceType, model.GraceType.BeforeBeat);
    assert.equal(grace.notes[0].fret, 9);
    assert.equal(grace.notes[0].slideTarget, main.notes[0]);
    assert.equal(main.notes[0].fret, 10);
    assert.equal(hammer.notes[0].hammerPullDestination, target.notes[0]);
    assert.equal(trackLyricsIn(bytes)[2], rawLyrics);
  });

test('returns actionable errors for unreadable and incompatible source scores', { timeout: 15_000 }, async t => {
  const url = await startServer(t);
  const unreadable = await uploadScore(url, '일반.xml', '<ordinary>Hello</ordinary>', t.signal);
  assert.equal(unreadable.status, 422);
  assert.match((await unreadable.json()).error, /MusicXML/u);
  const unsupported = await uploadScore(url, '파일.txt', 'text', t.signal);
  assert.equal(unsupported.status, 415);
  const xml = await importScore(url, '멜로디.xml', musicXmlFixture, t.signal);
  const exportStatus = (parts) => fetch(`${url}/api/export`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '합주', parts }), signal: t.signal,
  });
  const expired = await exportStatus([{ name: '멜로디', sourceId: 'missing-id', sourceTrackIndex: 0 }]);
  assert.equal(expired.status, 410);
  assert.equal((await expired.json()).sourceId, 'missing-id');
  const mismatch = await exportStatus([
    { name: '멜로디', sourceId: xml.sourceId, sourceTrackIndex: 0 },
    { name: '베이스', instrument: 33, notation: '[repeat] E2/1\n[repeat:2] E2/1\nR/1' },
  ]);
  assert.equal(mismatch.status, 422);
  assert.match((await mismatch.json()).error, /2마디.*박자표/u);
});

test('merges the Time Is Running Out part PDFs through the server into playable .gp', { timeout: 30_000 }, async t => {
  const sampleDir = new URL('../time/', import.meta.url);
  const files = await readdir(sampleDir).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const labels = ['기타12', '베이스', '건반'];
  const filenames = labels.map(label => files.find(name => name.normalize('NFC').endsWith(` ${label}.pdf`)));
  if (filenames.some(name => !name)) return t.skip('This test uses the three local time/ PDF samples.');

  const url = await startServer(t);
  const parts = [];
  let tempo;
  let artist;
  for (const [index, filename] of filenames.entries()) {
    const data = await readFile(new URL(encodeURIComponent(filename), sampleDir));
    const response = await post(`${url}/api/analyze`, { filename, data: data.toString('base64') }, t.signal);
    const analysis = await response.json();
    assert.ok(analysis.tracks.some(part => part.instrument === [27, 33, 0][index]), labels[index]);
    if (index === 0) {
      assert.equal(analysis.tracks.length, 2);
      for (const track of analysis.tracks) {
        assert.ok(parseNotation(track.notation).every(bar => bar.events.every(event => !event.pitches.length || event.strings?.length)),
          `${track.name} should keep printed TAB on every sounded event`);
      }
    }
    for (const part of analysis.tracks) {
      assert.equal(part.measures, 116, part.name);
      assert.ok(part.noteCount > 10, part.name);
      parts.push(part);
    }
    tempo ??= analysis.tempo;
    artist ??= analysis.artist;
  }
  assert.equal(artist, 'Muse');

  const bassIndex = parts.findIndex(part => part.instrument === 33);
  const lyrics = '안녕\nПривет\nSelam 🎵';
  parts[bassIndex].lyrics = lyrics;
  assert.match(parts[bassIndex].notation, /^(?:\[[^\]]+\]\s*)*4:5\//u);
  const title = '합주 — Time Is Running Out';
  const response = await post(`${url}/api/export`, { title, artist, tempo, parts }, t.signal);
  assert.ok(response.headers.get('Content-Disposition').includes(encodeURIComponent(`${title}.gp`)));
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.equal(trackLyricsIn(bytes)[bassIndex], lyrics);

  const score = importer.ScoreLoader.loadScoreFromBytes(bytes);
  assert.equal(score.title, title);
  assert.equal(score.artist, 'Muse');
  assert.equal(score.tempo, tempo);
  assert.equal(score.masterBars.length, 116);
  assert.deepEqual(score.tracks.map(track => track.name), parts.map(part => part.name));
  for (const track of score.tracks) assert.equal(track.staves[0].bars.length, 116, track.name);
  const bass = score.tracks[bassIndex].staves[0];
  assert.deepEqual(bass.tuning, [43, 38, 33, 28]);
  const note = bass.bars[0].voices[0].beats[0].notes[0];
  assert.equal(note.fret, 5);
  assert.equal(note.realValue, 33); // The fifth fret of the low E string is A1.
  const guitars = score.tracks.filter(track => track.playbackInfo.program >= 24 && track.playbackInfo.program <= 31)
    .map(track => track.staves[0]);
  assert.equal(guitars.length, 2);
  for (const [index, guitar] of guitars.entries()) {
    const bar28 = guitar.bars[27].voices[0].beats;
    assert.deepEqual(bar28.slice(0, 4).map(beat => [beat.displayStart, beat.duration, beat.notes.length > 0 && beat.notes.every(note => note.isDead)]),
      [[0, 16, true], [240, 16, true], [480, 16, true], [720, 16, true]]);
    assert.deepEqual(bar28.slice(0, 4).map(beat => beat.notes.map(note => guitar.tuning.length + 1 - note.string)), [[4], [4], [4], [4]]);
    assert.deepEqual(bar28.slice(4).map(beat => [beat.displayStart, beat.duration, beat.notes.map(note => note.fret)]),
      [[960, 8, [12, 10]], [1440, 8, [12, 10]], [1920, 8, [10, 8]], [2400, 8, [10, 8]], [2880, 8, [9, 7]], [3360, 8, [9, 7]]]);
    for (const number of [29, 30, 31, 33, 34, 35]) {
      const strums = guitar.bars[number - 1].voices[0].beats;
      assert.equal(strums.length, 8, `Bar ${number}`);
      assert.ok(strums.every(beat => beat.duration === 8 && beat.notes.length && beat.notes.every(note => note.isStringed)), `Bar ${number}`);
    }
    assert.deepEqual(guitar.bars[28].voices[0].beats[0].notes.map(note => note.fret), [0, 1, 2, 3, 3, 1]);
    const played = bar => guitar.bars[bar - 1].voices[0].beats.map(beat => [beat.duration, beat.dots,
      beat.notes.map(note => [note.string, note.fret, note.isDead])]);
    assert.deepEqual(played(71), played(69));
    assert.deepEqual(played(72), played(70));
    if (index === 1) {
      assert.deepEqual(played(73), played(69));
      assert.deepEqual(played(74), played(70));
      assert.deepEqual(guitar.bars[42].voices[0].beats[0].notes.map(note => [guitar.tuning.length + 1 - note.string, note.fret]), [[5, 2], [6, 0]]);
      for (const number of [75, 111]) {
        assert.deepEqual(guitar.bars[number - 1].voices[0].beats.map(beat => beat.duration), [4, 4, 16, 16, 8, 8, 8]);
      }
      const ending = guitar.bars[115].voices[0].beats;
      assert.deepEqual(ending.map(beat => beat.duration), [8, 8, 8, 8, 4, 4]);
      assert.ok(ending.at(-1).isRest);
    } else {
      for (const number of [74, 110]) {
        const beat = guitar.bars[number - 1].voices[0].beats.findLast(candidate => candidate.notes.length > 0);
        assert.equal(beat.duration, 8);
        assert.deepEqual(beat.notes.map(note => [guitar.tuning.length + 1 - note.string, note.fret, note.isDead]), [[5, 7, false]]);
      }
    }
  }
  const keyboards = score.tracks.filter(track => track.playbackInfo.program === 0).map(track => track.staves[0]);
  assert.equal(keyboards.length, 2);
  const hasNotes = (staff, bar) => staff.bars[bar - 1].voices[0].beats.some(beat => beat.notes.length);
  const [synth, piano] = keyboards;
  assert.ok(hasNotes(synth, 13) && hasNotes(synth, 49) && hasNotes(synth, 85));
  assert.ok(!hasNotes(synth, 28) && !hasNotes(synth, 81));
  assert.ok(hasNotes(piano, 81) && hasNotes(piano, 85) && !hasNotes(piano, 49));
  const vocals = score.tracks.find(track => track.playbackInfo.program === 53).staves[0];
  assert.deepEqual(vocals.bars[27].voices[0].beats.flatMap(beat => beat.lyrics?.[0] ? [beat.lyrics[0]] : []), ['Our', 'time', 'is']);
  assert.deepEqual(synth.bars[3].voices[0].beats.filter(beat => beat.chord).map(beat =>
    [beat.isRest, beat.displayStart, beat.chord.name]), [[true, 0, 'F'], [true, 1920, 'G']]);
});

test('exports the Antifreeze guitar 2 bar 16 grace slide from the source PDF', { timeout: 30_000 }, async t => {
  const sampleDir = new URL('../antifreeze/', import.meta.url);
  const files = await readdir(sampleDir).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const filename = files.find(name => /^\[G1\].* Antifreeze\.pdf$/u.test(name));
  if (!filename) return t.skip('This test uses the local Antifreeze [G1] PDF.');

  const url = await startServer(t);
  const data = (await readFile(new URL(encodeURIComponent(filename), sampleDir))).toString('base64');
  const analyzed = await post(`${url}/api/analyze`, { filename, data }, t.signal);
  const { tracks, tempo } = await analyzed.json();
  const track = tracks.find(part => part.name === '기타 2');
  assert.ok(track);
  const measure = parseNotation(track.notation)[15];
  assert.ok(measure.events.some((event, index, events) => event.grace === 'before'
    && event.strings?.some(note => note.string === 3 && note.fret === 9 && note.slide === 'legato')
    && events[index + 1]?.strings?.some(note => note.string === 3 && note.fret === 10)), track.notation.split('\n')[15]);

  const response = await post(`${url}/api/export`, { title: 'Antifreeze', tempo, parts: tracks }, t.signal);
  const score = importer.ScoreLoader.loadScoreFromBytes(new Uint8Array(await response.arrayBuffer()));
  const guitar = score.tracks.find(part => part.name === '기타 2').staves[0];
  const grace = guitar.bars[15].voices[0].beats.find(beat => beat.graceType === model.GraceType.BeforeBeat);
  assert.ok(grace);
  const origin = grace.notes.find(note => note.fret === 9 && note.string === guitar.tuning.length - 2);
  assert.ok(origin);
  assert.equal(origin.slideOutType, model.SlideOutType.Legato);
  assert.equal(origin.slideTarget?.fret, 10);
  assert.equal(origin.slideTarget?.string, origin.string);
});

test('keeps Antifreeze guitar bars 59–62 and later strums and staggered chords', { timeout: 30_000 }, async t => {
  const sampleDir = new URL('../antifreeze/', import.meta.url);
  const files = await readdir(sampleDir).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const filenames = ['[G1]', '[G2]'].map(prefix => files.find(name => name.startsWith(prefix) && name.endsWith(' Antifreeze.pdf')));
  if (filenames.some(name => !name)) return t.skip('This test uses the local Antifreeze guitar PDFs.');

  const url = await startServer(t);
  const parts = [];
  for (const filename of filenames) {
    const data = (await readFile(new URL(encodeURIComponent(filename), sampleDir))).toString('base64');
    const response = await post(`${url}/api/analyze`, { filename, data }, t.signal);
    parts.push(...(await response.json()).tracks);
  }
  const response = await post(`${url}/api/export`, { title: 'Antifreeze', parts }, t.signal);
  const score = importer.ScoreLoader.loadScoreFromBytes(new Uint8Array(await response.arrayBuffer()));
  const staves = score.tracks.map(track => track.staves[0]);
  assert.equal(staves.length, 3);
  assert.equal(score.masterBars.length, 125);
  for (const staff of staves) {
    const chords = staff.bars.slice(58, 62).map(bar => bar.voices.flatMap(voice => voice.beats)
      .filter(beat => beat.chord).map(beat => [beat.displayStart, beat.chord.name]));
    assert.deepEqual(chords, [[[0, 'FM7']], [[0, 'Em7']], [[0, 'FM7']], [[0, 'Em7']]]);
  }

  const [guitarOne, , strummedGuitar] = staves;
  const mainBeats = (staff, bar) => staff.bars[bar - 1].voices[0].beats;
  const tab = (staff, beat) => beat.notes.map(note => [staff.tuning.length + 1 - note.string, note.fret])
    .sort((a, b) => a[0] - b[0]);
  assert.deepEqual(mainBeats(guitarOne, 62).map(beat => [beat.duration, beat.dots, beat.isRest, beat.displayStart]),
    [[2, 0, false, 0], [4, 1, true, 1920], [8, 0, false, 3360]]);
  const wholeChord = mainBeats(strummedGuitar, 60);
  assert.equal(wholeChord.length, 1);
  assert.equal(wholeChord[0].duration, 1);
  assert.deepEqual(tab(strummedGuitar, wholeChord[0]), [[1, 0], [2, 3], [3, 0], [4, 2], [5, 2], [6, 0]]);
  for (const bar of [57, 58, 63, 64, 65, 66, 67]) {
    const beats = mainBeats(strummedGuitar, bar);
    assert.equal(beats.length, 8, `Bar ${bar}`);
    assert.ok(beats.every(beat => beat.duration === 8 && !beat.isRest), `Bar ${bar}`);
  }
  for (const bar of [70, 74, 78, 82]) {
    const [beat] = mainBeats(guitarOne, bar);
    assert.equal(beat.duration, 1, `Bar ${bar}`);
    assert.deepEqual(tab(guitarOne, beat), [[2, 3], [3, 5], [4, 4], [5, 5]], `Bar ${bar}`);
  }
  assert.deepEqual(tab(guitarOne, mainBeats(guitarOne, 125)[0]), [[2, 1], [3, 4], [4, 2], [5, 3]]);
});

test('keeps the Antifreeze melody PDF syllables on their notes and chords above the bar', { timeout: 30_000 }, async t => {
  const sampleDir = new URL('../antifreeze/', import.meta.url);
  const files = await readdir(sampleDir).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const filename = files.find(name => /^\[M\].* Antifreeze\.pdf$/u.test(name));
  if (!filename) return t.skip('This test uses the local Antifreeze [M] PDF.');

  const url = await startServer(t);
  const data = (await readFile(new URL(encodeURIComponent(filename), sampleDir))).toString('base64');
  const analyzed = await post(`${url}/api/analyze`, { filename, data }, t.signal);
  const { tracks, tempo, artist } = await analyzed.json();
  assert.equal(artist, '백예린');
  const [track] = tracks;
  const measures = parseNotation(track.notation);
  assert.deepEqual(measures[0].events.map(event => event.lyric || ''), ['', '우', '린']);
  assert.equal(measures[0].events[0].chord, 'G♭');
  assert.equal(measures[2].events[0].chord, 'D♭/F');
  assert.deepEqual(measures[2].events.slice(-2).map(event => event.lyric), ['어', '쩔']);

  const response = await post(`${url}/api/export`, { title: 'Antifreeze', artist, tempo, parts: tracks }, t.signal);
  const score = importer.ScoreLoader.loadScoreFromBytes(new Uint8Array(await response.arrayBuffer()));
  assert.equal(score.artist, '백예린');
  const { bars } = score.tracks[0].staves[0];
  const first = bars[0].voices[0].beats;
  assert.deepEqual(first.map(beat => [beat.displayStart, beat.lyrics?.[0] || '']), [[0, ''], [1920, '우'], [2880, '린']]);
  assert.equal(first[0].chord?.name, 'G♭');
  const versePairs = bars[32].voices[0].beats.filter(beat => beat.lyrics?.[1]).slice(0, 4).map(beat => beat.lyrics.slice(0, 2));
  assert.deepEqual(versePairs, [['낯', '숨'], ['익', '이'], ['은', '막'], ['거', '힐']]);
});

test('unfolds the printed Antifreeze vocal and drum repeats into the guitar timeline', { timeout: 30_000 }, async t => {
  const sampleDir = new URL('../antifreeze/', import.meta.url);
  const files = await readdir(sampleDir).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const filenames = ['[G1]', '[M]', '[D]'].map(prefix => files.find(name => name.startsWith(prefix) && name.endsWith(' Antifreeze.pdf')));
  if (filenames.some(name => !name)) return t.skip('This test uses the local Antifreeze guitar, melody and drum PDFs.');

  const url = await startServer(t);
  const sources = [];
  for (const filename of filenames) {
    const data = (await readFile(new URL(encodeURIComponent(filename), sampleDir))).toString('base64');
    sources.push(await (await post(`${url}/api/analyze`, { filename, data }, t.signal)).json());
  }
  const [guitar, vocal, drums] = sources;
  const sections = [{ start: 32, end: 49 }, { start: 83, end: 90 }];
  assert.deepEqual(vocal.repeatSections, sections);
  assert.deepEqual(drums.repeatSections, sections);
  assert.equal(vocal.tracks[0].measures, 99);
  assert.equal(drums.tracks[0].alternateNotation.length, 26);
  assert.equal(guitar.guideMelody.measures, 125);
  const parts = sources.flatMap(source => source.tracks.map(part => ({ ...part, title: source.title, repeatSections: source.repeatSections })));
  const guides = [{ ...guitar.guideMelody, title: guitar.title }];
  const synced = await (await post(`${url}/api/align`, { parts, guides }, t.signal)).json();
  assert.deepEqual(synced.warnings, []);
  assert.deepEqual(synced.parts.map(part => [part.index, part.measures]), [[2, 125], [3, 125]]);
  const syncedMelody = parseNotation(synced.parts[0].notation);
  const originalMelody = parseNotation(vocal.tracks[0].notation);
  const notes = bar => bar.events.map(event => [event.duration, event.dots, event.pitches]);
  const sourceBars = [[1, 50], [33, 50], [51, 91], [84, 91], [92, 99]]
    .flatMap(([start, end]) => Array.from({ length: end - start + 1 }, (_, index) => start + index));
  assert.deepEqual(syncedMelody.map(notes), sourceBars.map(bar => notes(originalMelody[bar - 1])));
  assert.deepEqual(syncedMelody[50].events.map(event => event.lyric).filter(Boolean), ['숨', '이', '막', '힐']);
  assert.deepEqual(syncedMelody[58].events.map(event => event.lyric).filter(Boolean), ['우', '리', '둘', '은']);

  for (const { index, notation } of synced.parts) parts[index].notation = notation;
  const response = await post(`${url}/api/export`, { title: 'Antifreeze', parts, concertKeys: synced.concertKeys }, t.signal);
  const score = importer.ScoreLoader.loadScoreFromBytes(new Uint8Array(await response.arrayBuffer()));
  assert.equal(score.masterBars.length, 125);
  assert.ok(score.masterBars.every(bar => !bar.isRepeatStart && !bar.isRepeatEnd));
  assert.ok(score.tracks.every(track => track.staves[0].bars.length === 125));
  assert.equal(score.tracks[0].staves[0].bars[58].keySignature, -5);
  const vocalBeats = score.tracks[2].staves[0].bars[58].voices[0].beats;
  assert.deepEqual(vocalBeats.filter(beat => beat.lyrics?.[0]).map(beat => [beat.notes[0].realValue, beat.lyrics[0]]),
    [[58, '우'], [61, '리'], [70, '둘'], [68, '은']]);
  const drum = score.tracks[3];
  const firstSecondPassStrike = drum.staves[0].bars[50].voices.flatMap(voice => voice.beats)
    .filter(beat => beat.notes.length).toSorted((a, b) => a.displayStart - b.displayStart)[0];
  assert.equal(firstSecondPassStrike.displayStart, 480);
  for (const bar of drum.staves[0].bars.slice(109, 117)) {
    const strikes = bar.voices.flatMap(voice => voice.beats).flatMap(beat => beat.notes.map(note =>
      [beat.displayStart, drum.percussionArticulations[note.percussionArticulation]?.outputMidiNumber]));
    assert.deepEqual(strikes, [[0, 36], [1920, 36]]);
  }
});

test('checks the supplied PDF corpus for measure-level review evidence and keeps tracks exportable', { timeout: 45_000 }, async t => {
  const files = [];
  for (const folder of ['antifreeze', 'reason', 'time', 'zombie']) {
    const directory = new URL(`../${folder}/`, import.meta.url);
    const names = await readdir(directory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    files.push(...names.filter(name => /\.pdf$/iu.test(name)).map(filename => ({ folder, directory, filename })));
  }
  if (!files.length) return t.skip('This test uses the local part PDF corpus.');

  const url = await startServer(t);
  for (const { folder, directory, filename } of files) {
    const data = (await readFile(new URL(encodeURIComponent(filename), directory))).toString('base64');
    const analysisResponse = await post(`${url}/api/analyze`, { filename, data }, t.signal);
    const { title, artist, tempo, tracks } = await analysisResponse.json();
    assert.ok(tracks.length, filename);
    for (const track of tracks) {
      assert.ok(Array.isArray(track.issues), filename);
      for (const issue of track.issues) {
        assert.ok(Number.isInteger(issue.bar) && issue.bar >= 1 && issue.bar <= track.measures, filename);
        assert.ok(issue.kind && issue.message.trim(), filename);
      }
    }
    if (folder === 'zombie' && filename.normalize('NFC').includes('기타12')) {
      const first = parseNotation(tracks[0].notation);
      for (const bar of [105, 106]) {
        const hasPrintedFret = first[bar - 1].events.some(event => event.strings?.some(note => note.string === 4 && note.fret === 7));
        const flagged = tracks[0].issues.some(issue => issue.bar === bar && issue.kind === 'tab-coverage');
        assert.ok(hasPrintedFret || flagged, `A printed TAB fret must be retained or reported in Zombie bar ${bar}.`);
      }
      const second = parseNotation(tracks[1].notation);
      for (const bar of [81, 82]) {
        assert.ok(second[bar - 1].events.some(event => event.strings?.length === 6), `Printed six-string chord in Zombie bar ${bar}`);
      }
    }

    const exported = await post(`${url}/api/export`, { title, artist, tempo, parts: tracks }, t.signal);
    const score = importer.ScoreLoader.loadScoreFromBytes(new Uint8Array(await exported.arrayBuffer()));
    assert.equal(score.tracks.length, tracks.length, filename);
    assert.equal(score.masterBars.length, Math.max(...tracks.map(track => track.measures)), filename);
  }
});
