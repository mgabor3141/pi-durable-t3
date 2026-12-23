// T3's shared Markdown code handles remark-math nodes (`inlineMath`, `math`), whose declarations come from
// mdast-util-math. This host does not install that parser package, so augment mdast's node maps with the two nodes the
// vendored code reads.
import type { Literal } from "mdast";

declare module "mdast" {
	interface InlineMath extends Literal {
		type: "inlineMath";
	}
	interface Math extends Literal {
		type: "math";
	}
	interface PhrasingContentMap {
		inlineMath: InlineMath;
		math: Math;
	}
	interface RootContentMap {
		inlineMath: InlineMath;
		math: Math;
	}
}
