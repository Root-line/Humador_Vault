/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./public/index.html', './public/js/**/*.js'],
  darkMode: 'class',
  theme: {
    extend: {
      fontFamily: {
        sans: ['Inter', 'system-ui', 'sans-serif'],
        serif: ['Playfair Display', 'Georgia', 'serif'],
      },
      colors: {
        obsidian: '#0d0c0b',
        charcoal: '#181614',
        charcoalLight: '#211e1b',
        loungeBorder: '#2a2520',
        gold: {
          DEFAULT: '#d4a359',
          light: '#e8c17d',
          dark: '#9e7334',
          muted: 'rgba(212, 163, 89, 0.14)',
        },
      },
      boxShadow: {
        grail: '0 0 24px -4px rgba(212, 163, 89, 0.28)',
        card: '0 10px 30px -12px rgba(0, 0, 0, 0.7)',
      },
    },
  },
  plugins: [],
};
