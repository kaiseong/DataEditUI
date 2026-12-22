import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";
import { AuthProvider } from "@/context/auth-context";
import { ThemeController } from "@/components/theme-selector";
import { THEME_BOOTSTRAP } from "@/lib/theme";
import "./theme.css";

// The two faces of the interface, both SIL OFL 1.1: Inter 4.001 variable, Latin
// subset (./fonts/LICENSE-Inter.txt), draws Latin and digits. Nothing sits
// between it and the Hangul face in the stack, so no fallback metric override.
const inter = localFont({
  src: "./fonts/InterLatin.woff2",
  weight: "100 900",
  display: "swap",
  variable: "--font-inter",
  adjustFontFallback: false,
});

// Noto Sans KR: Noto Sans CJK KR 2.004 without Han ideographs
// (./fonts/LICENSE-NotoSansCJK.txt). Three faces only: Hangul at 600 and 650
// takes the 700 face by font matching, so there is no 600 face.
const notoSansKr = localFont({
  src: [
    {
      path: "./fonts/NotoSansKR-Regular.subset.woff2",
      weight: "400",
      style: "normal",
    },
    {
      path: "./fonts/NotoSansKR-Medium.subset.woff2",
      weight: "500",
      style: "normal",
    },
    {
      path: "./fonts/NotoSansKR-Bold.subset.woff2",
      weight: "700",
      style: "normal",
    },
  ],
  display: "swap",
  variable: "--font-noto-kr",
  adjustFontFallback: false,
});

export const metadata: Metadata = {
  title: "DatasetUI · 로봇 데이터 작업대",
  description: "로봇 데이터셋 살펴보기, 선별·가공, 검증과 전달",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="ko"
      className={`${inter.variable} ${notoSansKr.variable}`}
      data-theme="dark"
      data-theme-preference="system"
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP }} />
      </head>
      <body>
        <ThemeController />
        <AuthProvider>{children}</AuthProvider>
      </body>
    </html>
  );
}
