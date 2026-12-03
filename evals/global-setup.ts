// @ts-expect-error ESM build script without .d.ts
import { compileRuntimeAssets } from '../scripts/compile-runtime-assets.mjs';

export default async function setup(): Promise<void> {
  const overlayDir = process.env.OVERLAY_DIR?.trim() || 'example/overlay';
  await compileRuntimeAssets({ overlayDir });
}
