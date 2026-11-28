module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  parserOptions: {
    project: './tsconfig.eslint.json',
  },
  plugins: ['@typescript-eslint'],
  extends: [
    'eslint:recommended',
    'plugin:@typescript-eslint/recommended',
    'plugin:@typescript-eslint/recommended-requiring-type-checking',
  ],
  rules: {
    'no-empty': 0,
    '@typescript-eslint/no-var-requires': 0,
    '@typescript-eslint/no-unused-vars': [1, { args: 'none', ignoreRestSiblings: true }],
  },
  overrides: [
    {
      // node:test возвращает промисы из test()/describe(), раннер ждёт их сам
      files: ['test/**/*.ts'],
      rules: {
        '@typescript-eslint/no-floating-promises': 0,
      },
    },
  ],
};
