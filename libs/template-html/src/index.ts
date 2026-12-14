// @aramo/template-html — Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a).
//
// The PURE template content code both ats-service (RTR / offer) and documents-service use: the
// editable html content contract (sanitise, parse, serialize, inline field markers, signing roles,
// rich blocks), the RTR-generated content contract + the closed binding catalog, and the inline
// field rules. Moved unchanged from apps/ats-service/src/rtr/ so neither service imports the
// other. No I/O, no Nest, no Prisma at load time (the one @aramo/documents reference is a
// type-only import, erased at build).
export * from './lib/rtr-template-content.js';
export * from './lib/rtr-html-content.js';
export * from './lib/rtr-inline-fields.js';
