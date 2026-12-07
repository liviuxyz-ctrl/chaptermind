/*
 * Compile-time check only (no runtime code): the v2 `Vectorize` binding class from
 * @cloudflare/workers-types must satisfy the structural `VectorizeLike` the Worker codes against.
 * Lives in its own file because the extension tsconfig (DOM lib, no workers-types) also compiles
 * index.ts through the tests, and `Vectorize` only exists in workers-types.
 * Checked by `npm run typecheck:worker` (tsc -p cloudflare-rag).
 */
import type { VectorizeLike } from './vectorize';

type Satisfies<T extends VectorizeLike> = T;

export type VectorizeV2BindingIsVectorizeLike = Satisfies<Vectorize>;
