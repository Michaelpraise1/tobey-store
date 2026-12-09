import type { Metadata } from "next";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { ClerkProvider } from "@clerk/nextjs";
import { Toaster } from "react-hot-toast";

export const metadata: Metadata = {
  metadataBase: new URL(
    process.env.NEXT_PUBLIC_BASE_URL || "https://tobey-studios.vercel.app",
  ),
  verification: {
    google: "8SUqQKZJJZizK6Euh4J1rT9r3m_OByjc5HsHXT_ZME8",
  },
  title: {
    template: "%s - Original Tobey Studios Store",
    default: "Original Tobey Studios",
  },
  description:
    "Unleash your fighting spirit with exclusive Mortal Fang Kombat gear. Premium merchandise for true warriors.",
  keywords: [
    "Mortal Kombat",
    "Mortal Fang Kombat",
    "Tobey Studios",
    "Anime merchandise",
    "Gaming gear",
    "Premium Apparel",
    "Tobey Store",
  ],
  openGraph: {
    title: {
      template: "%s - Original Tobey Studios Store",
      default: "Original Tobey Studios",
    },
    description:
      "Unleash your fighting spirit with exclusive Mortal Fang Kombat gear. Premium merchandise for true warriors.",
    url: "https://tobey-studios.vercel.app",
    siteName: "Original Tobey Studios",
    locale: "en_US",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: {
      template: "%s - Original Tobey Studios Store",
      default: "Original Tobey Studios",
    },
    description:
      "Unleash your fighting spirit with exclusive Mortal Fang Kombat gear. Premium merchandise for true warriors.",
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      "max-video-preview": -1,
      "max-image-preview": "large",
      "max-snippet": -1,
    },
  },
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <ClerkProvider>
      <div className="flex min-h-screen flex-col">
        <Header />
        <main className="flex-1">{children}</main>
        <Footer />
      </div>
      <Toaster position="bottom-right" />
    </ClerkProvider>
  );
}
