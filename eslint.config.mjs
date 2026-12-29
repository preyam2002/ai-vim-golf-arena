import js from "@eslint/js";

export default [
    js.configs.recommended,
    {
        ignores: [".next/*", "node_modules/*"]
    },
    {
        files: ["scripts/**/*.js"],
        languageOptions: {
            globals: { require: "readonly", __dirname: "readonly", console: "readonly" }
        }
    },
    {
        rules: {
            "no-unused-vars": "warn",
            "no-undef": "warn"
        }
    }
];
