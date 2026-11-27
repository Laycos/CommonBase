/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./app/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
    // Include the CommonBase UI components so their classes are generated.
    "../../dist/react/**/*.js",
  ],
  darkMode: "media",
  theme: { extend: {} },
  plugins: [],
};
