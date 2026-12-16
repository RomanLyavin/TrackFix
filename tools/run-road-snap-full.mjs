// End-to-end road-snapping acceptance run.
//
// Usage:
//   node tools/run-road-snap-full.mjs <track.fit|track.gpx> [--runs 2] [--pause 3000]
//        [--out app/build/test-output/road-snap]
//
// Each run goes through the real web pipeline (processRoadSnap -> TrackFixer)
// and uses a fresh-connection Node transport, because the public FOSSGIS
// servers close keep-alive connections and Node's fetch can hang on them.
//
// A run passes when:
//   - the road service returned a reference and the result was produced;
//   - the number of points, timestamps, sensors and existing elevation are kept;
//   - no point remains farther than the deviation threshold from the roads;
//   - two consecutive runs produce byte-identical GPX.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { installDomShim } from '../docs/tests/dom-shim.mjs';
installDomShim();

import { parseGpx } from '../docs/js/core/gpx.js';
import { processRoadSnap, parseTrack } from '../docs/js/core/fixengine.js';
import { createNodeFetch } from './node-fetch.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : true;
}

const inputPath = process.argv[2] && !process.argv[2].startsWith('--')
  ? path.resolve(process.argv[2])
  : path.join(root, 'Files', 'ошибка 2026-12-13', '2026-12-13 i221988863.fit');
const runs = Math.max(2, Number(arg('runs', 2)) || 2);
const pauseMs = Math.max(0, Number(arg('pause', 3000)) || 0);
const outDir = path.resolve(String(arg('out', path.join(root, 'app', 'build', 'test-output', 'road-snap'))));
const threshold = Math.max(0, Number(arg('threshold', 10)) || 10);
const profile = String(arg('profile', 'auto'));

if (!fs.existsSync(inputPath)) {
  console.error(`Input file not found: ${inputPath}`);
  process.exit(2);
}
fs.mkdirSync(outDir, { recursive: true });

const bytes = new Uint8Array(fs.readFileSync(inputPath));
const name = path.basename(inputPath);
const inputTrack = parseTrack(bytes, name, { reference: false });
const inputPoints = inputTrack.points || [];
if (inputPoints.length < 2) {
  console.error('Input track has fewer than 2 points.');
  process.exit(2);
}
console.log(`input: ${inputPath}`);
console.log(`points: ${inputPoints.length}, threshold: ${threshold} m, profile: ${profile}`);

function sameArray(a, b, label) {
  if (a.length !== b.length) return `${label}: length ${a.length} != ${b.length}`;
  for (let i = 0; i < a.length; i++) {
    const left = a[i] ?? null;
    const right = b[i] ?? null;
    if (typeof left === 'number' || typeof right === 'number') {
      if (!(Number(left) === Number(right))) return `${label}[${i}]: ${left} != ${right}`;
    } else if (left !== right) {
      return `${label}[${i}]: ${left} != ${right}`;
    }
  }
  return null;
}

function verifyOutput(outputText, snap) {
  const problems = [];
  const outputTrack = parseGpx(outputText, { reference: false });
  const outputPoints = outputTrack.points || [];
  if (outputPoints.length !== inputPoints.length) {
    problems.push(`point count ${outputPoints.length} != ${inputPoints.length}`);
    return { problems, outputPoints };
  }
  const timeProblem = sameArray(inputPoints.map((p) => p.timeMs), outputPoints.map((p) => p.timeMs), 'time');
  if (timeProblem) problems.push(timeProblem);
  const hrProblem = sameArray(inputPoints.map((p) => p.hr), outputPoints.map((p) => p.hr), 'hr');
  if (hrProblem) problems.push(hrProblem);
  const cadenceProblem = sameArray(inputPoints.map((p) => p.cadence), outputPoints.map((p) => p.cadence), 'cadence');
  if (cadenceProblem) problems.push(cadenceProblem);
  const powerProblem = sameArray(inputPoints.map((p) => p.power), outputPoints.map((p) => p.power), 'power');
  if (powerProblem) problems.push(powerProblem);
  for (let i = 0; i < inputPoints.length; i++) {
    if (inputPoints[i].ele == null) continue;
    if (outputPoints[i].ele == null || Math.abs(Number(outputPoints[i].ele) - Number(inputPoints[i].ele)) > 1e-6) {
      problems.push(`ele[${i}]: ${inputPoints[i].ele} != ${outputPoints[i].ele}`);
      break;
    }
  }
  if (snap) {
    if (!(snap.changedCount > 0) && !(snap.offRoadBefore > 0)) {
      problems.push('no coordinates were changed');
    }
    if (snap.offRoadAfter > 0) {
      problems.push(`points still off road: ${snap.offRoadAfter} (max ${snap.maxDeviationAfter.toFixed(1)} m)`);
    }
    if (snap.maxDeviationAfter > threshold + 0.05) {
      problems.push(`max deviation after ${snap.maxDeviationAfter.toFixed(2)} m > ${threshold} m`);
    }
  }
  return { problems, outputPoints };
}

const results = [];
for (let run = 1; run <= runs; run++) {
  if (run > 1 && pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
  const started = Date.now();
  console.log(`\n--- run ${run}/${runs} ---`);
  try {
    const result = await processRoadSnap(bytes, name, {
      detectPauses: false,
      fillMissingElevation: false,
      maxSpeedMetersPerSecond: 60,
      roadSnapProfile: profile,
      roadSnapMaxDeviationMeters: threshold,
      roadSnapReplaceAll: false
    }, {
      fetchImpl: createNodeFetch(),
      onProgress: ({ chunkIndex, chunkCount, stage }) => {
        if (stage === 'request') {
          console.log(`  request ${chunkIndex + 1}/${chunkCount}`);
        }
      }
    });
    const elapsedMs = Date.now() - started;
    const snap = result.snap || null;
    const { problems } = verifyOutput(result.outputText, snap);
    const outputPath = path.join(outDir, `${path.basename(name, path.extname(name))}_roadsnap_${run}.gpx`);
    fs.writeFileSync(outputPath, result.outputText, 'utf8');
    const summary = {
      run,
      elapsedMs,
      points: inputPoints.length,
      changed: snap ? snap.changedCount : null,
      matched: snap ? `${snap.matchedCount}/${snap.considered}` : null,
      simplified: snap ? snap.simplifiedPoints : null,
      chunks: snap ? snap.chunks : null,
      requests: snap ? snap.requests : null,
      offRoadBefore: snap ? snap.offRoadBefore : null,
      offRoadAfter: snap ? snap.offRoadAfter : null,
      deviationBeforeAvg: snap ? Number(snap.averageDeviationBefore.toFixed(2)) : null,
      deviationAfterAvg: snap ? Number(snap.averageDeviationAfter.toFixed(2)) : null,
      deviationAfterMax: snap ? Number(snap.maxDeviationAfter.toFixed(2)) : null,
      warnings: result.warnings || [],
      outputPath,
      problems
    };
    results.push(summary);
    console.log(JSON.stringify(summary, null, 2));
    if (problems.length) {
      console.log(`RUN ${run}: FAIL`);
    } else {
      console.log(`RUN ${run}: PASS`);
    }
  } catch (error) {
    const summary = {
      run,
      elapsedMs: Date.now() - started,
      error: `${error.name}: ${error.message}`,
      code: error.code || null,
      warnings: [],
      problems: ['run failed']
    };
    results.push(summary);
    console.log(JSON.stringify(summary, null, 2));
    console.log(`RUN ${run}: FAIL`);
  }
}

let deterministic = null;
if (results.length >= 2 && !results.some((r) => r.error)) {
  const first = fs.readFileSync(results[0].outputPath, 'utf8');
  const second = fs.readFileSync(results[1].outputPath, 'utf8');
  deterministic = first === second;
  if (!deterministic) {
    results[0].problems.push('run 1 and run 2 produced different GPX');
    results[1].problems.push('run 1 and run 2 produced different GPX');
  }
}

const failed = results.filter((r) => r.error || r.problems.length > 0).length;
const ok = failed === 0;
console.log('\n=== SUMMARY ===');
for (const result of results) {
  console.log(`run ${result.run}: ${result.error ? 'FAIL ' + result.error : (result.problems.length ? 'FAIL' : 'PASS')}`
    + (result.elapsedMs != null ? `, ${result.elapsedMs} ms` : '')
    + (result.offRoadAfter != null ? `, off-road after ${result.offRoadAfter}` : '')
    + (result.problems.length ? `, problems: ${result.problems.join('; ')}` : ''));
}
if (deterministic !== null) {
  console.log(`deterministic output: ${deterministic ? 'yes' : 'NO'}`);
}
console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL');
process.exitCode = ok ? 0 : 1;
