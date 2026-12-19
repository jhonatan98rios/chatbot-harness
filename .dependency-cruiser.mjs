// Layer and cycle rules. See docs/quality.md, "Layered architecture" section.
// Layers: domain (no internal deps), repositories and dtos (domain only),
// services (domain, repositories), controllers (services, dtos), index (entrypoint).
const UPPER_LAYERS = "^src/(controllers|services|dtos|repositories)/";
const ENTRYPOINT = "^src/index\\.ts$";

/** @type {import('dependency-cruiser').IConfiguration} */
export default {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment: "Dependency cycles are not allowed.",
      from: {},
      to: { circular: true },
    },
    {
      name: "domain-is-isolated",
      severity: "error",
      comment: "domain/ must not import other layers. Domain logic runs without I/O.",
      from: { path: "^src/domain/" },
      to: { path: `${UPPER_LAYERS}|${ENTRYPOINT}` },
    },
    {
      name: "repositories-no-upper-layers",
      severity: "error",
      comment: "repositories/ may depend only on domain/.",
      from: { path: "^src/repositories/" },
      to: { path: `^src/(controllers|services|dtos)/|${ENTRYPOINT}` },
    },
    {
      name: "dtos-no-upper-layers",
      severity: "error",
      comment: "dtos/ may depend only on domain/ (and zod).",
      from: { path: "^src/dtos/" },
      to: { path: `^src/(controllers|services|repositories)/|${ENTRYPOINT}` },
    },
    {
      name: "services-no-edge",
      severity: "error",
      comment: "services/ must not depend on controllers/ or dtos/ (edge code).",
      from: { path: "^src/services/" },
      to: { path: `^src/(controllers|dtos)/|${ENTRYPOINT}` },
    },
    {
      name: "no-entrypoint-import",
      severity: "error",
      comment: "Only the entrypoint may depend on index.ts. Nothing imports it.",
      from: { path: "^src/(controllers|services|dtos|repositories|domain)/" },
      to: { path: ENTRYPOINT },
    },
    {
      name: "src-no-tests",
      severity: "error",
      comment: "src/ code must not import from test/.",
      from: { path: "^src" },
      to: { path: "^test" },
    },
    {
      name: "no-orphans",
      severity: "warn",
      comment: "File with no incoming or outgoing dependencies.",
      from: { orphan: true, pathNot: [ENTRYPOINT, "\\.test\\.ts$", "^test/support/"] },
      to: {},
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsConfig: { fileName: "tsconfig.json" },
    tsPreCompilationDeps: true,
    includeOnly: "^(src|test)",
    exclude: { path: "\\.d\\.ts$" },
  },
};
