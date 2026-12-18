// Layer and cycle rules. See docs/quality.md, "Layered architecture" section.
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
      name: "domain-no-infra",
      severity: "error",
      comment: "domain/ must not import from infra/. Domain logic must run without network.",
      from: { path: "^src/domain" },
      to: { path: "^src/infra" },
    },
    {
      name: "infra-no-entrypoint",
      severity: "error",
      comment: "infra/ must not import from the entrypoint.",
      from: { path: "^src/infra" },
      to: { path: "^src/index\\.ts$" },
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
      from: { orphan: true, pathNot: ["^src/index\\.ts$", "\\.test\\.ts$"] },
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
