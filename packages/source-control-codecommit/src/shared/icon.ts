import type { SourceControlIcon } from "@t3tools/source-control-core/shared/definition";

// A commit graph on the AWS developer-tools gradient, drawn for T3 rather than copied from AWS art.
export const icon: SourceControlIcon = {
  viewBox: "0 0 64 64",
  gradients: [
    {
      id: "a",
      x1: 0,
      y1: 64,
      x2: 64,
      y2: 0,
      stops: [
        { offset: 0, color: "#2e27ad" },
        { offset: 1, color: "#527fff" },
      ],
    },
  ],
  paths: [
    {
      d: "M12 0h40a12 12 0 0 1 12 12v40a12 12 0 0 1-12 12H12A12 12 0 0 1 0 52V12A12 12 0 0 1 12 0Z",
      fill: { gradient: "a" },
    },
    { d: "M22 21v22M22 37c0-9 7-12 20-12", stroke: "#ffffff", strokeWidth: 4 },
    { d: "M16 16a6 6 0 1 0 12 0a6 6 0 1 0-12 0Z", fill: "#ffffff" },
    { d: "M16 48a6 6 0 1 0 12 0a6 6 0 1 0-12 0Z", fill: "#ffffff" },
    { d: "M36 22a6 6 0 1 0 12 0a6 6 0 1 0-12 0Z", fill: "#ffffff" },
  ],
};
