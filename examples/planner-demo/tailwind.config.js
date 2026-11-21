/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./app/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
    // Include the CommonBase UI components so their classes are generated.
    "./node_modules/@n4a/commonbase/dist/react/**/*.js",
  ],
  darkMode: "media",
  theme: { extend: {} },
  plugins: [],
};
