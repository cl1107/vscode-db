import type {ButtonHTMLAttributes} from 'react';

const paths={
  pin:'M7 2h6 M8 2v6l-4 4h12l-4-4V2 M10 12v6',
  submit:'M10 18V3 M4 9l6-6 6 6',
  export:'M10 12V2 M5 7l5-5 5 5 M3 11v6h14v-6',
  edit:'M3 14L14 3l3 3L6 17H3z M12 5l3 3 M2 19h16',
  terminal:'M2 3h16v14H2z M5 7l3 3-3 3 M10 13h5',
  close:'M5 5l10 10 M5 15L15 5',
  bottom:'M2 3h16v14H2z M2 10h16',
  column:'M3 3h14v14H3z M10 3v14',
  sort:'M6 7l4-4 4 4 M6 13l4 4 4-4',
  filter:'M2 3h16l-6.5 8v5l-3 1v-6z',
  trash:'M3 5h14 M7 5V2h6v3 M5 6l1 12h8l1-12 M9 9v6 M12 9v6',
  table:'M2 3h16v14H2z M2 7h16 M7 7v10 M13 7v10',
  chart:'M2 2v15h16 M6 14V9 M10 14V4 M14 14V7',
  refresh:'M3 10a7 7 0 0112-5l2 2 M17 3v4h-4 M17 10a7 7 0 01-12 5l-2-2 M3 17v-4h4',
  search:'M14 8.5a5.5 5.5 0 11-11 0 5.5 5.5 0 0111 0z M13 13l5 5',
  add:'M3 10h14 M10 3v14',
  remove:'M3 10h14',
  revert:'M7 2L2 7l5 5 M2 7h10a5 5 0 010 10H7',
  panel:'M2 3h16v14H2z M11 3v14'
};

type Props=ButtonHTMLAttributes<HTMLButtonElement>&{icon:keyof typeof paths;label:string};
export function ResultIcon({icon}:{icon:keyof typeof paths}){
  return <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[icon]}/></svg>;
}

export function ResultButton({icon,label,...props}:Props){
  return <button type="button" className="icon-button" title={label} aria-label={label} {...props}>
    <ResultIcon icon={icon}/>
  </button>;
}
