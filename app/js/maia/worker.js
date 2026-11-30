// Maia 3 (the CSSLab of the University of Toronto, AGPL-3.0: maiachess.com's model) in a Web Worker of its own, started
// by the backend worker as Stockfish's are: onnxruntime-web on the processor — WebAssembly, multi-threaded (the window
// is cross-origin isolated) — with the runtime files the natural voice uses (/voice/: the same onnxruntime-web build).
// The model (/engine/maia3.onnx, 45.7 MB) comes with the app. Encoding a position and reading the answer is the
// backend's (backend/engine/maia.js): this worker only runs the network.
//
// Messages: { type: 'init', url, threads }  -> { type: 'ready' } | { type: 'error', message }
//           { type: 'run', id, tokens (Float32Array, batch × 64 × 12), eloSelf, eloOppo (Float32Array, batch) }
//             -> { type: 'result', id, move (Float32Array, batch × 4352), value (Float32Array, batch × 3) }
//              | { type: 'error', id, message }
import * as ort from 'onnxruntime-web';

ort.env.wasm.wasmPaths = '/voice/';
let session = null;

async function init({ url, threads }) {
  ort.env.wasm.numThreads = Math.max(1, Number(threads) || 1);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`its model could not be read (HTTP ${res.status})`);
  session = await ort.InferenceSession.create(new Uint8Array(await res.arrayBuffer()), {
    executionProviders: ['wasm'],
    // (maiachess.com's choice: 'basic' gives the unoptimised model's outputs exactly, 'all' moved its probabilities by
    // up to 0.6 points)
    graphOptimizationLevel: 'basic',
    // (its threads sleep between positions instead of spinning: Stockfish may be searching beside it)
    extra: { session: { intra_op: { allow_spinning: '0' } } },
  });
}

self.onmessage = async e => {
  const m = e.data || {};
  try {
    if (m.type === 'init') {
      await init(m);
      self.postMessage({ type: 'ready' });
    } else if (m.type === 'run') {
      if (!session) throw new Error('Maia is not loaded');
      const batch = m.eloSelf.length;
      const out = await session.run({
        tokens: new ort.Tensor('float32', m.tokens, [batch, 64, 12]),
        elo_self: new ort.Tensor('float32', m.eloSelf, [batch]),
        elo_oppo: new ort.Tensor('float32', m.eloOppo, [batch]),
      });
      const move = new Float32Array(out.logits_move.data);
      const value = new Float32Array(out.logits_value.data);
      for (const t of Object.values(out)) t.dispose?.();
      self.postMessage({ type: 'result', id: m.id, move, value }, [move.buffer, value.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, message: err?.message || String(err) });
  }
};
