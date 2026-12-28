import type { Metadata, Viewport } from 'next';
import {
  IBM_Plex_Sans_Thai,
  IBM_Plex_Sans_Thai_Looped,
  JetBrains_Mono,
  Kanit,
  Mali,
  Noto_Sans_Thai_Looped,
  Sarabun,
  Space_Grotesk,
} from 'next/font/google';
import './globals.css';

const spaceGrotesk = Space_Grotesk({
  subsets: ['latin'],
  variable: '--font-display',
  weight: ['500', '600', '700'],
});

const ibmPlexThai = IBM_Plex_Sans_Thai({
  subsets: ['thai', 'latin'],
  variable: '--font-sans',
  weight: ['400', '500', '600', '700'],
});

const ibmPlexThaiLooped = IBM_Plex_Sans_Thai_Looped({
  subsets: ['thai', 'latin'],
  variable: '--font-lyric-plex-looped',
  weight: ['500', '600', '700'],
  display: 'swap',
});

const notoThaiLooped = Noto_Sans_Thai_Looped({
  subsets: ['thai', 'latin'],
  variable: '--font-lyric-noto-looped',
  weight: ['500', '600', '700'],
  display: 'swap',
});

const sarabun = Sarabun({
  subsets: ['thai', 'latin'],
  variable: '--font-lyric-sarabun',
  weight: ['500', '600', '700'],
  display: 'swap',
});

const mali = Mali({
  subsets: ['thai', 'latin'],
  variable: '--font-lyric-mali',
  weight: ['500', '600', '700'],
  display: 'swap',
});

const kanit = Kanit({
  subsets: ['thai', 'latin'],
  variable: '--font-lyric-kanit',
  weight: ['500', '600', '700'],
  display: 'swap',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  variable: '--font-mono',
  weight: ['400', '600', '700'],
});

export const metadata: Metadata = {
  title: 'BandBox Karaoke — Stem AI 5-Channel Studio',
  description:
    'JBL BandBox Trio-inspired Web Karaoke with 4-Stem AI (Vocals/Guitar/Drums/Others), real-time Pitch/Tempo, MV Karaoke Lyrics, QR Queue, and Google Drive 5TB FLAC Cache.',
};

export const viewport: Viewport = {
  colorScheme: 'dark',
  themeColor: '#0b0d12',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="th"
      className={`${spaceGrotesk.variable} ${ibmPlexThai.variable} ${ibmPlexThaiLooped.variable} ${notoThaiLooped.variable} ${sarabun.variable} ${mali.variable} ${kanit.variable} ${jetbrainsMono.variable}`}
    >
      <head>
        <meta name="color-scheme" content="dark" />
      </head>
      <body className="min-h-screen bg-[#0b0d12] text-[#f3f5f8] antialiased selection:bg-[#ff5a1f]/30 selection:text-white">
        {children}
      </body>
    </html>
  );
}
