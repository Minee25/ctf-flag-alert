const toastCategoryColors = {
  'General Skills': {
    bg: 'rgba(92, 240, 184, 0.11)',
    border: 'rgba(92, 240, 184, 0.30)',
    dot: '#5cf0b8',
    text: '#6ef7c0'
  },
  'Web Exploitation': {
    bg: 'rgba(56, 189, 248, 0.11)',
    border: 'rgba(56, 189, 248, 0.30)',
    dot: '#38bdf8',
    text: '#7dd3fc'
  },
  'Cryptography': {
    bg: 'rgba(167, 139, 250, 0.12)',
    border: 'rgba(167, 139, 250, 0.32)',
    dot: '#a78bfa',
    text: '#c4b5fd'
  },
  'Binary Exploitation': {
    bg: 'rgba(251, 113, 133, 0.11)',
    border: 'rgba(251, 113, 133, 0.30)',
    dot: '#fb7185',
    text: '#fda4af'
  },
  'Forensics': {
    bg: 'rgba(251, 191, 36, 0.11)',
    border: 'rgba(251, 191, 36, 0.30)',
    dot: '#fbbf24',
    text: '#fcd34d'
  },
  'Reverse Engineering': {
    bg: 'rgba(52, 211, 153, 0.11)',
    border: 'rgba(52, 211, 153, 0.30)',
    dot: '#34d399',
    text: '#6ee7b7'
  }
};

function applyToastCategory(element, category) {
  const theme = Object.hasOwn(toastCategoryColors, category)
    ? toastCategoryColors[category]
    : toastCategoryColors['General Skills'];
  element.style.setProperty('--pill-bg', theme.bg);
  element.style.setProperty('--pill-border', theme.border);
  element.style.setProperty('--pill-dot', theme.dot);
  element.style.setProperty('--pill-text', theme.text);
}
