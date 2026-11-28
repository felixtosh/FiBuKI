import nextConfig from "eslint-config-next";

export default [
  ...nextConfig,
  {
    // #822: eslint-plugin-react-hooks 7.1 reports every compiler finding, not
    // just the first per component: 99 existing sites. Warn until they are fixed.
    rules: {
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/set-state-in-render": "warn",
      "react-hooks/refs": "warn",
      "react-hooks/purity": "warn",
      "react-hooks/immutability": "warn",
      "react-hooks/preserve-manual-memoization": "warn",
      "react-hooks/use-memo": "warn",
    },
  },
  {
    ignores: [
      ".next/**",
      "out/**",
      "build/**",
      "dist/**",
      "node_modules/**",
      "functions/lib/**",
      "functions/node_modules/**",
      "next-env.d.ts",
      "extensions/**/dist/**",
    ],
  },
];
