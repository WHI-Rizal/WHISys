/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "./src/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        // Palet merek WHI Tour & Travel, diambil dari logo.
        // brand-500 = oranye logo (#FF6A00): dekorasi/ikon saja, kontras teks putih cuma 2,9:1.
        // brand-600 = untuk tombol & teks aksen di latar terang (kontras putih 4,9:1, lolos WCAG AA).
        brand: {
          50: '#FFF4EB', 100: '#FFE6D2', 200: '#FFCBA6', 300: '#FFA666', 400: '#FF8433',
          500: '#FF6A00', 600: '#C24A00', 700: '#A03D00', 800: '#7A2F00', 900: '#4F1E00',
        },
        gold: '#FFB800',      // kuning logo
        'brand-cyan': '#00CFFF', // biru muda logo (pin lokasi)
        'brand-blue': '#1E6FBF', // biru tua logo
      },
    },
  },
  plugins: [],
}
