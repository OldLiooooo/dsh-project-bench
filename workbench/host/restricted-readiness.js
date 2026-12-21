// T32 runtime readiness registry, separated from restricted-surface.js so orchestration/unified
// dispatch can read it without importing the surface module back (which already imports orchestration).
const surfaceByContext = new WeakMap()
const CORDIS_ROOT = Symbol.for('cordis.root')
// The workbench plugin receives a child Cordis context, while dispatch callers may hold the root
// context. Cordis exposes the shared root under `Symbol.for('cordis.root')`; plain unit doubles fall
// back to their own object identity.
const keyOf = (ctx) => (ctx && ctx[CORDIS_ROOT]) || ctx

export function publishRestrictedSurface(ctx, surface) {
  if (ctx && surface) surfaceByContext.set(keyOf(ctx), surface)
}

export function unpublishRestrictedSurface(ctx, surface) {
  const key = keyOf(ctx)
  if (ctx && surfaceByContext.get(key) === surface) surfaceByContext.delete(key)
}

/** Read-only status used by dispatch preflight. A caller-supplied flag is never accepted here. */
export function restrictedSurfaceStatus(ctx) {
  const surface = ctx && surfaceByContext.get(keyOf(ctx))
  if (!surface) return { registered: false, guardInstalled: false, reason: 'RESTRICTED_SURFACE_NOT_REGISTERED' }
  const guardInstalled = surface.guardInstalled()
  return {
    registered: true, guardInstalled, attachedCount: surface.attachedCount(),
    allowedNames: surface.allowedNames(), reason: guardInstalled ? null : 'RESTRICTED_GUARD_UNAVAILABLE',
  }
}
