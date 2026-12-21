import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'Charge Success Platform — simulated fleet',
  description: 'Reported charger uptime next to first-time charge success. Simulated data.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div className="notice" role="note">
          <strong>Simulated data.</strong> Every charger, driver and number here comes from a seeded
          simulation. No real operator, manufacturer or customer is represented.
        </div>
        {children}
      </body>
    </html>
  );
}
