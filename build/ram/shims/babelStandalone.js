/**
 * Stand-in for `@babel/standalone` (2.8 MB), which `utils/ScriptTransformer.ts` uses only to parse
 * `.ts`/`.tsx`/`.jsx` **source** files.
 *
 * We never hand it source: the RAM tool feeds the calculator the same JavaScript that viteburner
 * uploads to the game, so every file is `.js` and `ScriptTransformer.parseAST` takes the acorn
 * branch. If this is ever reached, the input was not transformed first.
 */
export const packages = {
  parser: {
    parse() {
      throw new Error("babel parser shim: the RAM tool expects pre-transformed JavaScript, not TypeScript/JSX source")
    },
  },
}
