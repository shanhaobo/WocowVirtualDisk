/** @type {import('tailwindcss').Config} */
export default {
  darkMode: 'class',
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['"Segoe UI Variable"', '"Segoe UI"', '"Microsoft YaHei UI"', 'system-ui', 'sans-serif'],
        mono: ['"Cascadia Code"', '"Consolas"', 'monospace'],
      },
      colors: {
        fluent: {
          accent: '#0067C0',
          accentHover: '#1975C5',
          accentDark: '#60CDFF',
          accentDarkHover: '#52B8E8',
        },
      },
    },
  },
  plugins: [],
}
