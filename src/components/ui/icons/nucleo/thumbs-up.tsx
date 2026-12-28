import { SVGProps } from "react";

export function ThumbsUp(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      height="18"
      width="18"
      viewBox="0 0 18 18"
      xmlns="http://www.w3.org/2000/svg"
      {...props}
    >
      <g
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.5"
      >
        <path d="M2.25 8.25h2.5v7h-2.5z" />
        <path d="M4.75 8.75 8 2.75c1.1 0 1.9.9 1.75 2L9.25 7.25h4.6c1.05 0 1.8.98 1.55 2l-1.15 4.5c-.22.88-1 1.5-1.92 1.5H4.75" />
      </g>
    </svg>
  );
}
