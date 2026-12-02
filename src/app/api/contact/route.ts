import { google } from 'googleapis';
import { NextResponse } from 'next/server';

const CRM_LANDING_PAGE_KEY = 'bcl_pub_booclient-team_metabolic-leads-c34498';
const CRM_API_URL = 'https://clientcrmsystem.vercel.app/api/public/leads';

const CONCERN_LABELS: Record<string, string> = {
  blood_sugar: 'Lowering High Fasting / Post-meal Blood Sugar',
  weight_management: 'Managing Stubborn Belly Fat & Weight',
  medicine_reduction: 'Reducing Reliance on Daily Diabetic Medications',
  diet_confusion: 'Overcoming Diet Confusion with Sustainable Habits',
  preventive: 'Preventive Health (Family History of Diabetes)',
};

export async function POST(request: Request) {
  try {
    const body = await request.json();

    // 1. Validate required fields from BookingModal
    const {
      fullName,
      name,
      age,
      email,
      phone,
      sessionDate,
      primaryConcern,
      ticketId,
    } = body as {
      fullName?: string;
      name?: string;
      age?: string | number;
      email?: string;
      phone?: string;
      sessionDate?: string;
      primaryConcern?: string;
      ticketId?: string;
    };

    const resolvedName = (fullName || name || '').trim();
    const resolvedEmail = (email || '').trim();

    if (!resolvedName || !resolvedEmail) {
      return NextResponse.json(
        { error: 'Full name and email address are required.' },
        { status: 400 }
      );
    }

    const clientEmail = process.env.GOOGLE_CLIENT_EMAIL;
    const privateKey = process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n');
    const spreadsheetId = process.env.GOOGLE_SHEET_ID;

    if (!clientEmail || !privateKey || !spreadsheetId) {
      console.error(
        '[Google Sheets API Error]: Missing GOOGLE_CLIENT_EMAIL, GOOGLE_PRIVATE_KEY, or GOOGLE_SHEET_ID environment variables.'
      );
      return NextResponse.json(
        { error: 'Google Sheets configuration is incomplete. Please contact support.' },
        { status: 500 }
      );
    }

    // 2. Authenticate with Google using Service Account JWT (avoids deprecated GoogleAuth credentials option)
    const auth = new google.auth.JWT({
      email: clientEmail,
      key: privateKey,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });

    const sheets = google.sheets({ version: 'v4', auth });

    // 3. Prepare shared payloads
    const timestamp = new Date().toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
    });
    const concernLabel = primaryConcern
      ? CONCERN_LABELS[primaryConcern] || primaryConcern
      : '—';

    const resolvedAge = age !== undefined && age !== null ? String(age).trim() : '';

    // 4. Dual Server-Side CRM Forwarding (runs independently so Sheets errors never block CRM capture)
    const forwardToCRM = async (): Promise<{ ok: boolean; status?: number; error?: string }> => {
      try {
        const summaryParts = [
          resolvedAge ? `Age: ${resolvedAge}` : null,
          sessionDate?.trim() ? `Slot: ${sessionDate.trim()}` : null,
          concernLabel !== '—' ? `Goal: ${concernLabel}` : null,
          ticketId?.trim() ? `Ticket: ${ticketId.trim()}` : null,
        ].filter(Boolean);

        const crmRes = await fetch(CRM_API_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            landingPageKey: CRM_LANDING_PAGE_KEY,
            name: resolvedName,
            phone: phone?.trim() || undefined,
            email: resolvedEmail,
            message: summaryParts.join(' | ') || undefined,
            formData: {
              age: resolvedAge || undefined,
              sessionDate: sessionDate?.trim() || undefined,
              primaryConcern: concernLabel,
              ticketId: ticketId?.trim() || undefined,
            },
            landingPageUrl: request.headers.get('referer') || undefined,
          }),
        });

        if (!crmRes.ok) {
          const crmErr = await crmRes.text().catch(() => '');
          console.warn('[CRM Forward Warning]:', crmRes.status, crmErr);
          return { ok: false, status: crmRes.status, error: crmErr };
        }
        return { ok: true, status: crmRes.status };
      } catch (crmError) {
        const errMsg = crmError instanceof Error ? crmError.message : 'Unknown CRM error';
        console.warn('[CRM Forward Warning]:', errMsg);
        return { ok: false, error: errMsg };
      }
    };

    const appendToSheetWithRetry = async (maxAttempts = 3) => {
      const rowValues = [
        [
          timestamp,
          resolvedName,
          resolvedEmail,
          phone?.trim() || '—',
          sessionDate?.trim() || '—',
          concernLabel,
          ticketId?.trim() || '—',
          resolvedAge || '—',
        ],
      ];

      let lastErr: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          return await sheets.spreadsheets.values.append({
            spreadsheetId,
            range: process.env.GOOGLE_SHEET_RANGE || 'Sheet1!A:H',
            valueInputOption: 'RAW',
            requestBody: { values: rowValues },
          });
        } catch (err) {
          lastErr = err;
          if (attempt < maxAttempts) {
            await new Promise((resolve) => setTimeout(resolve, attempt * 300));
          }
        }
      }
      throw lastErr;
    };

    const [sheetResult, crmResult] = await Promise.allSettled([
      appendToSheetWithRetry(),
      forwardToCRM(),
    ]);

    if (sheetResult.status === 'rejected') {
      throw sheetResult.reason;
    }

    const crmOutcome =
      crmResult.status === 'fulfilled'
        ? crmResult.value
        : { ok: false, error: 'CRM promise rejected' };

    return NextResponse.json(
      { success: true, crmForwarded: crmOutcome.ok, crmStatus: crmOutcome.status },
      { status: 200 }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('[Google Sheets API Error]:', message);
    return NextResponse.json(
      { error: 'Failed to submit form. Please try again later.' },
      { status: 500 }
    );
  }
}
