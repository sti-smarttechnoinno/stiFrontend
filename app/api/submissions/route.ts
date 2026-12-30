import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { fetchFromBackend } from "../backend-helper";
import { checkRateLimit as sharedRateLimit, requireAuth } from "../auth-session";
import { escapeHtml, extractSafeResendAttachment, readBoundedJson, sanitizeHttpUrl } from "../form-security";

export interface FileAttachment {
  name: string;
  url: string; // base64 data URL
}

export interface SubmissionItem {
  id: number | string;
  candidate_name: string;
  candidate?: string; // alias for UI compatibility
  email: string;
  phone: string;
  position: string;
  city?: string;
  nationality?: string;
  experience?: string;
  education?: string;
  linkedin?: string;
  portfolio?: string;
  salary?: string;
  availability?: string;
  message?: string;
  cv_file?: FileAttachment | string | null;
  cover_file?: FileAttachment | string | null;
  cert_file?: FileAttachment | string | null;
  status: string; // New, Reviewing, Shortlisted, Interview, Accepted, Rejected
  created_at?: string;
  submitted?: string;
}

// In-Memory Rate Limiting: Max 3 submissions per 10 minutes per IP
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_MAX = 3;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);

  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }

  if (entry.count >= RATE_LIMIT_MAX) {
    return false;
  }

  entry.count += 1;
  return true;
}

let memorySubmissions: SubmissionItem[] | null = null;

export async function GET(req: NextRequest) {
  const { errorResponse } = await requireAuth(req, "submissions:view");
  if (errorResponse) return errorResponse;

  try {
    const res = await fetchFromBackend("/submissions", { cache: "no-store" }, 10000);
    if (res && res.ok) {
      const data = await res.json().catch(() => null);
      if (Array.isArray(data)) {
        const normalized = data.map((item: any) => ({
          ...item,
          candidate: item.candidate_name || item.candidate || "Unknown Candidate",
          candidate_name: item.candidate_name || item.candidate || "Unknown Candidate",
          submitted: item.created_at ? new Date(item.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : item.submitted || "Just now",
        }));
        memorySubmissions = normalized;
        return NextResponse.json(normalized);
      }
    }
  } catch (err) {
    console.error("Backend fetch error for submissions:", err);
  }

  return NextResponse.json(memorySubmissions || []);
}

export async function POST(req: NextRequest) {
  try {
    const rateLimited = sharedRateLimit(req, "form-submissions", 3, 10 * 60 * 1000);
    if (rateLimited) return rateLimited;

    const { data: body, errorResponse: bodyError } = await readBoundedJson(req, 12 * 1024 * 1024);
    if (bodyError) return bodyError;

    // 2. Anti-Spam Honeypot Check
    if (body.hp_website && String(body.hp_website).trim() !== "") {
      return NextResponse.json({ success: true, message: "Application received." });
    }

    // 3. Validation
    const firstName = String(body.firstName || body.first_name || "").trim();
    const lastName = String(body.lastName || body.last_name || "").trim();
    const candidateName = body.candidate_name || body.candidate || `${firstName} ${lastName}`.trim();
    const email = String(body.email || "").trim();
    const phone = String(body.phone || "").trim();
    const position = String(body.position || "").trim();

    if (!candidateName || !email || !phone || !position) {
      return NextResponse.json(
        { error: "Missing required fields: Name, Email, Phone, and Target Position are required." },
        { status: 400 }
      );
    }

    const newId = Date.now();
    const formattedDate = new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

    const submissionData: SubmissionItem = {
      id: newId,
      candidate_name: candidateName,
      candidate: candidateName,
      email,
      phone,
      position,
      city: body.city || "",
      nationality: body.nationality || "",
      experience: body.experience || "",
      education: body.education || "",
      linkedin: sanitizeHttpUrl(body.linkedin),
      portfolio: sanitizeHttpUrl(body.portfolio),
      salary: body.salary || "",
      availability: body.availability || "",
      message: body.message || "",
      cv_file: body.cv_file || body.cvName || null,
      cover_file: body.cover_file || body.coverName || null,
      cert_file: body.cert_file || body.certName || null,
      status: "New",
      created_at: new Date().toISOString(),
      submitted: formattedDate,
    };

    if (!memorySubmissions) {
      memorySubmissions = [];
    }
    memorySubmissions.unshift(submissionData);
    if (memorySubmissions.length > 200) {
      memorySubmissions.length = 200;
    }

    // 4. Save to Backend Database
    try {
      await fetchFromBackend("/submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...submissionData,
          cv_file: typeof submissionData.cv_file === "object" ? JSON.stringify(submissionData.cv_file) : submissionData.cv_file,
          cover_file: typeof submissionData.cover_file === "object" ? JSON.stringify(submissionData.cover_file) : submissionData.cover_file,
          cert_file: typeof submissionData.cert_file === "object" ? JSON.stringify(submissionData.cert_file) : submissionData.cert_file,
        }),
      }, 10000);
    } catch (err) {
      console.error("Failed to post submission to backend DB:", err);
    }

    // 5. Send Notification Email via Resend API
    const resendApiKey = process.env.RESEND_API_KEY;
    if (resendApiKey) {
      try {
        const toEmail = process.env.RESEND_TO_EMAIL || "administration@sti.dz";
        const fromEmail = process.env.RESEND_FROM_EMAIL || "STI Recruitment <onboarding@resend.dev>";

        const emailAttachments: Array<{ filename: string; content: string }> = [];

        const cvAtt = extractSafeResendAttachment(submissionData.cv_file, `CV_${candidateName.replace(/\s+/g, "_")}.pdf`);
        if (cvAtt) emailAttachments.push(cvAtt);

        const coverAtt = extractSafeResendAttachment(submissionData.cover_file, `Cover_${candidateName.replace(/\s+/g, "_")}.pdf`);
        if (coverAtt) emailAttachments.push(coverAtt);

        const certAtt = extractSafeResendAttachment(submissionData.cert_file, `Certificates_${candidateName.replace(/\s+/g, "_")}.pdf`);
        if (certAtt) emailAttachments.push(certAtt);

        const getFileName = (fileObj: any) => {
          if (!fileObj) return "None";
          if (typeof fileObj === "object" && fileObj.name) return escapeHtml(fileObj.name);
          if (typeof fileObj === "string") return fileObj.startsWith("data:") ? "Uploaded Document" : escapeHtml(fileObj);
          return "Uploaded Document";
        };

        const safeLinkedin = sanitizeHttpUrl(submissionData.linkedin);
        const safePortfolio = sanitizeHttpUrl(submissionData.portfolio);

        const emailHtml = `
          <div style="font-family: Arial, sans-serif; max-width: 650px; margin: 0 auto; border: 1px solid #e5e7eb; border-radius: 16px; padding: 24px; background-color: #ffffff;">
            <div style="background-color: #D71920; padding: 20px; border-radius: 12px; text-align: center; color: #ffffff; margin-bottom: 24px;">
              <h2 style="margin: 0; font-size: 22px; font-weight: bold;">New Job Application Received</h2>
              <p style="margin: 6px 0 0 0; font-size: 14px; opacity: 0.95;">SARL Smart Technologie Innovation - Recruitment Portal</p>
            </div>

            <div style="margin-bottom: 20px;">
              <h3 style="color: #111827; font-size: 16px; border-bottom: 2px solid #f3f4f6; padding-bottom: 8px; margin-bottom: 12px;">Candidate Personal & Contact Details</h3>
              <p><strong>Candidate Name:</strong> ${escapeHtml(candidateName)}</p>
              <p><strong>Target Position:</strong> <span style="color: #D71920; font-weight: bold; font-size: 15px;">${escapeHtml(position)}</span></p>
              <p><strong>Email Address:</strong> <a href="mailto:${encodeURIComponent(email)}">${escapeHtml(email)}</a></p>
              <p><strong>Phone Number:</strong> <a href="tel:${encodeURIComponent(phone)}">${escapeHtml(phone)}</a></p>
              <p><strong>City / Wilaya:</strong> ${escapeHtml(submissionData.city || "N/A")}</p>
              <p><strong>Nationality:</strong> ${escapeHtml(submissionData.nationality || "N/A")}</p>
            </div>

            <div style="margin-bottom: 20px;">
              <h3 style="color: #111827; font-size: 16px; border-bottom: 2px solid #f3f4f6; padding-bottom: 8px; margin-bottom: 12px;">Professional Background & Preferences</h3>
              <p><strong>Years of Experience:</strong> ${escapeHtml(submissionData.experience || "N/A")}</p>
              <p><strong>Education Level:</strong> ${escapeHtml(submissionData.education || "N/A")}</p>
              <p><strong>Expected Salary:</strong> ${escapeHtml(submissionData.salary || "N/A")}</p>
              <p><strong>Notice Period / Availability:</strong> ${escapeHtml(submissionData.availability || "N/A")}</p>
            </div>

            ${safeLinkedin || safePortfolio ? `
            <div style="margin-bottom: 20px;">
              <h3 style="color: #111827; font-size: 16px; border-bottom: 2px solid #f3f4f6; padding-bottom: 8px; margin-bottom: 12px;">Online Profiles & Links</h3>
              ${safeLinkedin ? `<p><strong>LinkedIn Profile:</strong> <a href="${escapeHtml(safeLinkedin)}">${escapeHtml(safeLinkedin)}</a></p>` : ""}
              ${safePortfolio ? `<p><strong>Portfolio / Website:</strong> <a href="${escapeHtml(safePortfolio)}">${escapeHtml(safePortfolio)}</a></p>` : ""}
            </div>` : ""}

            ${submissionData.message ? `
            <div style="margin-bottom: 20px;">
              <h3 style="color: #111827; font-size: 16px; border-bottom: 2px solid #f3f4f6; padding-bottom: 8px; margin-bottom: 12px;">Cover Note / Additional Comments</h3>
              <div style="background-color: #f9fafb; padding: 14px; border-radius: 10px; font-style: italic; color: #374151; border: 1px solid #f3f4f6;">
                "${escapeHtml(submissionData.message)}"
              </div>
            </div>` : ""}

            <div style="margin-bottom: 20px;">
              <h3 style="color: #111827; font-size: 16px; border-bottom: 2px solid #f3f4f6; padding-bottom: 8px; margin-bottom: 12px;">Uploaded Attachments</h3>
              <p><strong>Curriculum Vitae (CV):</strong> ${getFileName(submissionData.cv_file)}</p>
              <p><strong>Cover Letter:</strong> ${getFileName(submissionData.cover_file)}</p>
              <p><strong>Certificates:</strong> ${getFileName(submissionData.cert_file)}</p>
            </div>

            <div style="text-align: center; margin-top: 28px; padding-top: 16px; border-top: 1px solid #e5e7eb; font-size: 12px; color: #9ca3af;">
              <p>Review and manage this application inside your STI Admin Console under Applications / Submissions.</p>
            </div>
          </div>
        `;

        const emailPayload: any = {
          from: fromEmail,
          to: [toEmail],
          subject: `New Job Application: ${candidateName} - ${position}`,
          html: emailHtml,
        };

        if (emailAttachments.length > 0) {
          emailPayload.attachments = emailAttachments;
        }

        await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${resendApiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(emailPayload),
        });
      } catch (emailErr) {
        console.error("Failed to send notification email via Resend:", emailErr);
      }
    }

    return NextResponse.json({ success: true, submission: submissionData });
  } catch (err: any) {
    console.error("Submission POST handler error:", err);
    return NextResponse.json({ error: "Failed to submit application" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  const { errorResponse } = await requireAuth(req, "submissions:manage");
  if (errorResponse) return errorResponse;

  try {
    const body = await req.json();
    const { id, status } = body;

    if (!id || !status) {
      return NextResponse.json({ error: "Missing id or status" }, { status: 400 });
    }

    if (!memorySubmissions) {
      memorySubmissions = [];
    }

    const index = memorySubmissions.findIndex((s) => String(s.id) === String(id));
    if (index !== -1) {
      memorySubmissions[index].status = status;
    }

    // Update in backend DB
    try {
      await fetchFromBackend(`/submissions/${encodeURIComponent(String(id))}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      }, 10000);
    } catch {}

    return NextResponse.json({ success: true, submission: memorySubmissions[index] || null });
  } catch {
    return NextResponse.json({ error: "Failed to update submission status" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const { errorResponse } = await requireAuth(req, "submissions:manage");
  if (errorResponse) return errorResponse;

  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");

    if (!id) {
      return NextResponse.json({ error: "Missing id" }, { status: 400 });
    }

    if (!memorySubmissions) {
      memorySubmissions = [];
    }

    memorySubmissions = memorySubmissions.filter((s) => String(s.id) !== String(id));

    try {
      await fetchFromBackend(`/submissions/${encodeURIComponent(String(id))}`, {
        method: "DELETE",
      }, 10000);
    } catch {}

    return NextResponse.json({ success: true });
  } catch {
    return NextResponse.json({ error: "Failed to delete submission" }, { status: 500 });
  }
}
