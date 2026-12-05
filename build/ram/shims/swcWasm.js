/**
 * Stand-in for `@swc/wasm-web`, used by `transformScript` (the actual TypeScript compiler). RAM
 * calculation only needs `parseAST`, so nothing here should ever run.
 */
export function transformSync() {
  throw new Error("swc shim: transformSync is not used for RAM calculation")
}
