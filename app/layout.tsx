import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL(
    process.env.NEXT_PUBLIC_BASE_URL || "https://www.originaltobeystudios.com",
  ),
  alternates: {
    canonical: "https://www.originaltobeystudios.com",
  },
  verification: {
    google: "8SUqQKZJJZizK6Euh4J1rT9r3m_OByjc5HsHXT_ZME8",
  },
};

const RootLayout=({children}:{children: React.ReactNode })=>{

  return (
    <html lang="en">
      <body className="font-poppins antialiased">{children}</body>
    </html>
  );
}

export default RootLayout;
