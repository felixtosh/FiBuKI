import nextConfig from "eslint-config-next";

export default [
  ...nextConfig,
  {
    // #822 lowered these to warn for the 99 sites eslint-plugin-react-hooks 7.1
    // found; #846 fixed them or disabled each on its line with a reason. Errors
    // again: a new site needs a fix or its own reasoned disable.
    rules: {
      "react-hooks/set-state-in-effect": "error",
      "react-hooks/set-state-in-render": "error",
      "react-hooks/refs": "error",
      "react-hooks/purity": "error",
      "react-hooks/immutability": "error",
      "react-hooks/preserve-manual-memoization": "error",
      "react-hooks/use-memo": "error",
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
