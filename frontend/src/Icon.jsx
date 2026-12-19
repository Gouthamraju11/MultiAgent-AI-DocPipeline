const paths = {
  upload: 'M12 16V3m-5 5 5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
  download: 'M12 3v13m-5-5 5 5 5-5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3',
  file: 'M14 2H5v20h14V7zM14 2v6h5M8 12h8m-8 4h6',
  type: 'M4 7V4h16v3m-8-3v16m-4 0h8',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  clear: 'M6 6l12 12M6 18 18 6',
  new: 'M12 5v14M5 12h14',
  classify: 'M3 3h9l10 10-9 9L3 12zM8 7a1 1 0 1 0 .01 0',
  extract: 'M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5M8 10h8m-8 4h6',
  validate: 'M12 2 3 6v5c0 5 4 9 9 11 5-2 9-6 9-11V6zM8 12l3 3 5-6',
  check: 'M4 12l5 5L20 6',
  warning: 'M12 8v5m0 3v.1M12 2a10 10 0 1 0 .01 0',
  source: 'm7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  reset: 'M4 4v6h6M4 10a8.4 8.4 0 1 1 1 7',
}

export function Icon({ name, size = 17 }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  )
}
