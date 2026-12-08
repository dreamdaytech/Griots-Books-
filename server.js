// server.ts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import express from "express";
import multer from "multer";
import { createServer as createViteServer } from "vite";

// src/domain/rbac.ts
var EDITORIAL_ROLES = [
  "editor",
  "managing_editor",
  "editor_in_chief",
  "proofreader",
  "designer",
  "publishing_manager",
  "platform_admin",
  "super_admin"
];
var ADMIN_ROLES = ["platform_admin", "super_admin"];
var PUBLISHING_MANAGER_ROLES = [
  "publishing_manager",
  "managing_editor",
  "editor_in_chief",
  "platform_admin",
  "super_admin"
];
function hasAnyRole(user, allowed) {
  if (!user || !Array.isArray(user.roles)) return false;
  return user.roles.some((r) => allowed.includes(r));
}
function canAccessEditorialWorkspace(user) {
  return hasAnyRole(user, EDITORIAL_ROLES);
}
function canAccessPeerReviewWorkspace(user) {
  return canAccessEditorialWorkspace(user) || hasAnyRole(user, ["reviewer"]);
}
function canManageReviewers(user) {
  return canAccessEditorialWorkspace(user);
}
function canSubmitPeerReview(user, manuscript) {
  if (!user || user.accountStatus === "suspended") return false;
  if (user.uid === manuscript.authorId && !canAccessEditorialWorkspace(user)) return false;
  if (canAccessEditorialWorkspace(user)) return true;
  if (hasAnyRole(user, ["reviewer"]) && Array.isArray(manuscript.assignedReviewerIds) && manuscript.assignedReviewerIds.includes(user.uid)) {
    return true;
  }
  return false;
}
function canAccessAdminConsole(user) {
  return hasAnyRole(user, ADMIN_ROLES);
}
function canReleasePublication(user) {
  return hasAnyRole(user, PUBLISHING_MANAGER_ROLES);
}
function canViewManuscript(user, manuscript) {
  if (!user) return false;
  if (user.accountStatus === "suspended") return false;
  if (manuscript.authorId === user.uid) return true;
  if (canAccessEditorialWorkspace(user)) return true;
  if (manuscript.assignedEditorId && manuscript.assignedEditorId === user.uid) return true;
  if (Array.isArray(manuscript.assignedReviewerIds) && manuscript.assignedReviewerIds.includes(user.uid)) {
    return true;
  }
  return false;
}
function canViewComment(user, comment) {
  if (!user) return false;
  if (canAccessEditorialWorkspace(user)) return true;
  if (comment.authorId === user.uid) return true;
  if (comment.manuscriptAuthorId === user.uid) {
    return comment.visibility === "author_visible";
  }
  return false;
}
function filterVisibleComments(user, comments) {
  return comments.filter((c) => canViewComment(user, c));
}

// src/domain/peerReview.ts
var MANUSCRIPT_SECTIONS = [
  { key: "title_abstract", label: "Title & Abstract", shortLabel: "Abstract" },
  { key: "introduction", label: "Introduction & Context", shortLabel: "Introduction" },
  { key: "literature_review", label: "Literature & Scholarship", shortLabel: "Literature" },
  { key: "methodology", label: "Methodology & Approach", shortLabel: "Methodology" },
  { key: "results_analysis", label: "Findings & Analysis", shortLabel: "Findings" },
  { key: "discussion_conclusion", label: "Discussion & Conclusion", shortLabel: "Discussion" },
  { key: "references_appendices", label: "References & Appendices", shortLabel: "References" },
  { key: "overall_structure", label: "Overall Structure & Prose", shortLabel: "Structure" }
];
var MANUSCRIPT_SECTION_LABELS = Object.fromEntries(
  MANUSCRIPT_SECTIONS.map((s) => [s.key, s.label])
);
function clampRubricScore(value) {
  if (!Number.isFinite(value)) return 3;
  return Math.max(1, Math.min(5, Math.round(value)));
}
function calculateOverallScore(scores) {
  const keys = ["originality", "rigor", "clarity", "citations"];
  const total = keys.reduce((sum, key) => sum + clampRubricScore(scores[key]), 0);
  return Math.round(total / keys.length * 10) / 10;
}
function validatePeerReviewInput(input) {
  const keys = ["originality", "rigor", "clarity", "citations"];
  for (const key of keys) {
    const val = input.rubricScores[key];
    if (!Number.isInteger(val) || val < 1 || val > 5) {
      return { valid: false, error: `Rubric score for "${key}" must be an integer between 1 and 5.` };
    }
  }
  if (input.annotations.length > 30) {
    return { valid: false, error: "A review may contain at most 30 section annotations." };
  }
  for (const ann of input.annotations) {
    if (!ann.comment || ann.comment.trim().length === 0) {
      return { valid: false, error: "Each section annotation must include feedback text." };
    }
    if (ann.comment.trim().length > 1500) {
      return { valid: false, error: "Each section annotation must be 1,500 characters or fewer." };
    }
  }
  if (input.status === "submitted" && input.summaryFeedback.trim().length < 10) {
    return {
      valid: false,
      error: "Please provide at least 10 characters of summary feedback before submitting a peer review."
    };
  }
  if (input.summaryFeedback.trim().length > 5e3) {
    return { valid: false, error: "Summary feedback must be 5,000 characters or fewer." };
  }
  return { valid: true };
}
function canViewPeerReview(user, review) {
  if (!user || user.accountStatus === "suspended") return false;
  if (canAccessEditorialWorkspace(user)) return true;
  return review.reviewerId === user.uid;
}
function filterVisiblePeerReviews(user, reviews) {
  return reviews.filter((r) => canViewPeerReview(user, r));
}

// src/domain/workflow.ts
var ACADEMIC_PUBLICATION_TYPES = [
  "academic_research",
  "journal_submission",
  "conference_paper",
  "thesis_dissertation",
  "research_report"
];
var STATUS_LABELS = {
  draft: "Draft",
  submitted: "Submitted",
  under_initial_review: "Under Initial Review",
  assessment_completed: "Assessment Completed",
  quotation_pending: "Quotation Pending",
  awaiting_payment: "Awaiting Payment",
  editing_in_progress: "Editing in Progress",
  author_revision_required: "Author Revision Required",
  formatting_in_progress: "Formatting in Progress",
  awaiting_proof_approval: "Awaiting Proof Approval",
  approved_for_publication: "Approved for Publication",
  published: "Published",
  rejected: "Rejected",
  withdrawn: "Withdrawn",
  cancelled: "Cancelled"
};
var TERMINAL_STATUSES = ["published", "rejected", "withdrawn", "cancelled"];
var BASE_EDITORIAL_TRANSITIONS = {
  draft: ["submitted", "cancelled"],
  submitted: ["under_initial_review", "author_revision_required", "rejected", "withdrawn"],
  under_initial_review: ["assessment_completed", "author_revision_required", "editing_in_progress", "rejected"],
  assessment_completed: ["quotation_pending", "editing_in_progress", "author_revision_required", "approved_for_publication", "rejected"],
  quotation_pending: ["awaiting_payment", "editing_in_progress", "cancelled"],
  awaiting_payment: ["editing_in_progress", "formatting_in_progress", "cancelled"],
  editing_in_progress: ["author_revision_required", "formatting_in_progress", "awaiting_proof_approval"],
  author_revision_required: ["submitted", "under_initial_review", "withdrawn"],
  formatting_in_progress: ["awaiting_proof_approval", "approved_for_publication"],
  awaiting_proof_approval: ["approved_for_publication", "formatting_in_progress", "author_revision_required"],
  approved_for_publication: ["published"],
  published: [],
  rejected: [],
  withdrawn: [],
  cancelled: []
};
var ACADEMIC_OVERRIDES = {
  // Academic works require peer/editorial assessment before editing/publication and skip commercial quotation gates unless requested
  submitted: ["under_initial_review", "author_revision_required", "rejected", "withdrawn"],
  under_initial_review: ["assessment_completed", "author_revision_required", "rejected"],
  assessment_completed: ["author_revision_required", "editing_in_progress", "formatting_in_progress", "approved_for_publication", "rejected"]
};
function getAllowedTransitions(currentStatus, publicationType, actor, manuscriptAuthorId) {
  if (TERMINAL_STATUSES.includes(currentStatus)) {
    return [];
  }
  const isEditorial = canAccessEditorialWorkspace(actor);
  const isAuthor = actor.uid === manuscriptAuthorId;
  const isAcademic = ACADEMIC_PUBLICATION_TYPES.includes(publicationType);
  if (isEditorial) {
    const map = isAcademic ? { ...BASE_EDITORIAL_TRANSITIONS, ...ACADEMIC_OVERRIDES } : BASE_EDITORIAL_TRANSITIONS;
    const candidates = map[currentStatus] || [];
    return candidates.filter((next) => {
      if (next === "published") return canReleasePublication(actor);
      return true;
    });
  }
  if (isAuthor) {
    if (currentStatus === "draft") return ["submitted", "withdrawn"];
    if (currentStatus === "author_revision_required") return ["submitted", "withdrawn"];
    if (currentStatus === "awaiting_proof_approval") return ["approved_for_publication", "author_revision_required"];
    if (currentStatus === "submitted" || currentStatus === "quotation_pending") return ["withdrawn"];
  }
  return [];
}
function canTransitionStatus(from, to, publicationType, actor, manuscriptAuthorId) {
  if (from === to) {
    return { allowed: false, reason: "Manuscript is already in this status." };
  }
  const allowedNext = getAllowedTransitions(from, publicationType, actor, manuscriptAuthorId);
  if (!allowedNext.includes(to)) {
    return {
      allowed: false,
      reason: `Transition from "${STATUS_LABELS[from]}" to "${STATUS_LABELS[to]}" is not permitted for your role or publication type.`
    };
  }
  return { allowed: true };
}
var ALLOWED_MANUSCRIPT_EXTENSIONS = [".pdf", ".docx", ".doc", ".txt", ".md"];
var ALLOWED_MANUSCRIPT_MIMES = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/msword",
  "text/plain",
  "text/markdown"
];
var MAX_MANUSCRIPT_FILE_BYTES = 25 * 1024 * 1024;
function validateFileUploadMeta(file) {
  const lower = file.name.toLowerCase();
  const hasAllowedExt = ALLOWED_MANUSCRIPT_EXTENSIONS.some((ext) => lower.endsWith(ext));
  if (!hasAllowedExt) {
    return {
      valid: false,
      error: `Unsupported file extension. Allowed formats: ${ALLOWED_MANUSCRIPT_EXTENSIONS.join(", ")}`
    };
  }
  if (file.type && !ALLOWED_MANUSCRIPT_MIMES.includes(file.type)) {
    return {
      valid: false,
      error: `Unsupported MIME type (${file.type}). Upload a valid PDF, DOCX, DOC, TXT, or Markdown document.`
    };
  }
  if (file.size <= 0) {
    return { valid: false, error: "Uploaded file cannot be empty." };
  }
  if (file.size > MAX_MANUSCRIPT_FILE_BYTES) {
    return { valid: false, error: "File exceeds the 25 MB upload limit." };
  }
  return { valid: true };
}

// src/data/seedData.ts
var ASSET_IMAGES = {
  heroAtelier: "/src/assets/images/hero_publishing_atelier_1795006814678.jpg",
  coverMonograph: "/src/assets/images/cover_sample_monograph_1795006816253.jpg",
  coverClimate: "/src/assets/images/cover_sample_climate_1795006817826.jpg",
  coverEthics: "/src/assets/images/cover_sample_ethics_1795006817020.jpg",
  editorialStudio: "/src/assets/images/editorial_studio_typesetting_1795006817488.jpg"
};
var SEED_TIME = "2026-10-15T10:00:00.000Z";
var DEFAULT_PLATFORM_SETTINGS = {
  id: "global",
  platformName: "Griots Books",
  tagline: "Stories. Memory. Legacy.",
  primaryColor: "#22170D",
  accentColor: "#946000",
  contactEmail: "editorial@griotsbooks.example",
  contactPhone: "+1 (555) 014-8920 [Draft Placeholder]",
  businessAddress: "Editorial Offices \u2014 Configure in Administration Settings [Draft Placeholder]",
  aiAssistanceEnabled: false,
  updatedAt: SEED_TIME
};
var DEFAULT_SERVICES = [
  {
    id: "srv_eval",
    name: "Manuscript Evaluation",
    description: "Comprehensive editorial assessment covering structure, argument clarity, market or scholarly fit, and recommended next stages.",
    category: "Manuscript Evaluation",
    pricingMethod: "flat_fee",
    basePrice: 280,
    currency: "USD",
    estimatedTurnaround: "5-7 business days",
    requirements: "Full manuscript draft in DOCX or PDF format.",
    active: true,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME
  },
  {
    id: "srv_dev_edit",
    name: "Developmental Editing",
    description: "Deep structural, narrative, and organizational editing for books, monographs, and long-form research manuscripts.",
    category: "Developmental Editing",
    pricingMethod: "per_word",
    basePrice: 0.04,
    currency: "USD",
    estimatedTurnaround: "14-21 business days",
    requirements: "Complete manuscript and publication objectives summary.",
    active: true,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME
  },
  {
    id: "srv_copyedit",
    name: "Copyediting & Line Polish",
    description: "Sentence-level clarity, grammar, citation consistency (Chicago, APA, MLA, or Vancouver), and style-sheet alignment.",
    category: "Copyediting",
    pricingMethod: "per_word",
    basePrice: 0.03,
    currency: "USD",
    estimatedTurnaround: "7-12 business days",
    requirements: "Finalized draft ready for language refinement.",
    active: true,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME
  },
  {
    id: "srv_proofread",
    name: "Proofreading",
    description: "Final pre-publication inspection of formatted page proofs for typographical errors, pagination, and running headers.",
    category: "Proofreading",
    pricingMethod: "per_page",
    basePrice: 2.5,
    currency: "USD",
    estimatedTurnaround: "5-7 business days",
    requirements: "Typeset PDF proof or near-final formatted manuscript.",
    active: true,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME
  },
  {
    id: "srv_formatting",
    name: "Book Formatting & Typesetting",
    description: "Print-ready interior layout, chapter styling, front-matter pages, tables of contents, and digital reflowable eBook preparation.",
    category: "Book Formatting",
    pricingMethod: "flat_fee",
    basePrice: 450,
    currency: "USD",
    estimatedTurnaround: "7-10 business days",
    requirements: "Copyedited manuscript and preferred trim dimensions.",
    active: true,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME
  },
  {
    id: "srv_cover",
    name: "Custom Book Cover Design",
    description: "Bespoke front, spine, and back cover composition tailored to trade, literary, or academic standards.",
    category: "Cover Design",
    pricingMethod: "flat_fee",
    basePrice: 520,
    currency: "USD",
    estimatedTurnaround: "7-10 business days",
    requirements: "Book synopsis, title metadata, and print specifications if applicable.",
    active: true,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME
  },
  {
    id: "srv_isbn_doi",
    name: "ISBN, ISSN & DOI Registration Assistance",
    description: "Guided metadata preparation and agency registration tracking for book ISBNs, journal ISSNs, and academic DOIs.",
    category: "ISBN Assistance",
    pricingMethod: "flat_fee",
    basePrice: 140,
    currency: "USD",
    estimatedTurnaround: "3-5 business days",
    requirements: "Approved publication metadata and edition format details.",
    active: true,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME
  },
  {
    id: "srv_print_prep",
    name: "Print Preparation & Partner Coordination",
    description: "Pre-press specification review, paper stock selection, binding guidance, and local printing partner quotation coordination.",
    category: "Printing",
    pricingMethod: "custom_quote",
    basePrice: 0,
    currency: "USD",
    estimatedTurnaround: "Custom schedule by print run",
    requirements: "Approved print-ready interior PDF and cover wrap.",
    active: true,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME
  }
];
var SAMPLE_JOURNALS = [
  {
    id: "jrn_urban_systems",
    title: "Journal of Civic Architecture & Urban Systems",
    issn: "Pending Registration (Sample)",
    identifierStatus: "pending_registration",
    description: "Sample peer-reviewed quarterly covering civic infrastructure, sustainable urbanism, and spatial policy.",
    discipline: "Architecture & Urban Studies",
    reviewModel: "double_anonymous",
    editorInChief: "Editorial Board (Sample)",
    sections: ["Original Research", "Policy Briefs", "Archival Essays"],
    active: true,
    isSample: true,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME
  },
  {
    id: "jrn_maritime_hist",
    title: "Maritime & Environmental Humanities Review",
    issn: "Pending Registration (Sample)",
    identifierStatus: "pending_registration",
    description: "Sample interdisciplinary scholarly journal examining coastal heritage, cartography, and climate history.",
    discipline: "Environmental Humanities",
    reviewModel: "single_anonymous",
    editorInChief: "Editorial Board (Sample)",
    sections: ["Research Articles", "Cartographic Notes", "Book Reviews"],
    active: true,
    isSample: true,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME
  },
  {
    id: "jrn_applied_ethics",
    title: "Quarterly Review of Applied Ethics & Governance",
    issn: "Pending Registration (Sample)",
    identifierStatus: "pending_registration",
    description: "Sample open-inquiry journal dedicated to technology governance, bioethics, and institutional accountability.",
    discipline: "Philosophy & Public Policy",
    reviewModel: "open",
    editorInChief: "Editorial Board (Sample)",
    sections: ["Peer-Reviewed Papers", "Symposium Commentaries"],
    active: true,
    isSample: true,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME
  }
];
var SAMPLE_PUBLICATIONS = [
  {
    id: "pub_sample_structura",
    authorId: "sample_author_1",
    authorName: "G. Elias (Sample Author)",
    title: "Structura: Civic Form and Timber Tectonics",
    subtitle: "Sample Monograph Edition",
    abstract: "Sample catalogue entry illustrating a hardcover architectural monograph prepared with developmental editing, custom cover design, and print-ready typesetting.",
    publicationType: "book",
    category: "Architecture & Design",
    format: "both",
    accessType: "paid",
    price: 42,
    currency: "USD",
    identifierStatus: "pending_registration",
    coverUrl: ASSET_IMAGES.coverMonograph,
    excerpt: "Sample Excerpt \u2014 Chapter 1: Structural Honesty in Public Spaces. This sample record demonstrates how approved monographs appear in the public catalogue once released by a Publishing Manager.",
    releaseStatus: "published",
    isSample: true,
    publishedAt: SEED_TIME,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME
  },
  {
    id: "pub_sample_coastlines",
    authorId: "sample_author_2",
    authorName: "Dr. E. R. Vance (Sample Researcher)",
    title: "Ancient Coastlines & Maritime Cultures",
    subtitle: "A Cartographic & Archaeological Study (Sample)",
    abstract: "Sample academic volume demonstrating scholarly monograph formatting, bibliography verification, and multi-format digital/print availability.",
    publicationType: "academic_research",
    category: "Environmental Humanities",
    format: "both",
    accessType: "free",
    identifierStatus: "pending_registration",
    coverUrl: ASSET_IMAGES.coverClimate,
    excerpt: "Sample Excerpt \u2014 Section I: Bathymetric Reconstructions of Early Trade Harbors. Full digital access and citation metadata are displayed here for published academic releases.",
    releaseStatus: "published",
    isSample: true,
    publishedAt: SEED_TIME,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME
  },
  {
    id: "pub_sample_essays",
    authorId: "sample_author_3",
    authorName: "M. Lindqvist (Sample Author)",
    title: "Essays & Reflections on Institutional Trust",
    subtitle: "Selected Literary & Civic Writings (Sample)",
    abstract: "Sample literary essay collection showcasing clean book interior design, copyediting, and clothbound print specifications.",
    publicationType: "book",
    category: "Essays & Humanities",
    format: "print",
    accessType: "paid",
    price: 28,
    currency: "USD",
    identifierStatus: "unassigned",
    coverUrl: ASSET_IMAGES.coverEthics,
    excerpt: "Sample Excerpt \u2014 Essay IV: On Long-Horizon Editing. Every public catalogue entry preserves clear edition metadata and separates draft manuscripts from released titles.",
    releaseStatus: "published",
    isSample: true,
    publishedAt: SEED_TIME,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME
  },
  {
    id: "pub_sample_article_peer_review",
    authorId: "sample_author_2",
    authorName: "Editorial Research Group (Sample)",
    title: "Designing Transparent Editorial Workflows for Independent Presses",
    subtitle: "Sample General & Editorial Article",
    abstract: "Sample online article demonstrating digital-first reading layout, keyword taxonomy, and clear separation of editorial review from commercial services.",
    publicationType: "general_article",
    category: "Publishing Practice",
    format: "digital",
    accessType: "free",
    identifierStatus: "unassigned",
    coverUrl: ASSET_IMAGES.editorialStudio,
    excerpt: "Transparent editorial governance begins with clear state transitions, confidential peer feedback channels, and versioned manuscript stewardship. Authors always know which revision is under review while internal editorial deliberations remain protected.",
    releaseStatus: "published",
    isSample: true,
    publishedAt: SEED_TIME,
    createdAt: SEED_TIME,
    updatedAt: SEED_TIME
  }
];
var SAMPLE_PUBLIC_AUTHORS = [
  {
    uid: "sample_author_1",
    displayName: "G. Elias (Sample)",
    affiliation: "School of Spatial Studies (Sample Institution)",
    bio: "Sample author profile demonstrating monograph publication and architectural writing credits.",
    discipline: "Architecture & Urban History",
    isSample: true,
    updatedAt: SEED_TIME
  },
  {
    uid: "sample_author_2",
    displayName: "Dr. E. R. Vance (Sample)",
    affiliation: "Institute for Coastal Archaeology (Sample Institution)",
    bio: "Sample researcher profile showcasing peer-reviewed journal articles and cartographic monographs.",
    orcid: "0000-0000-0000-0000 (Sample)",
    discipline: "Maritime Archaeology",
    isSample: true,
    updatedAt: SEED_TIME
  },
  {
    uid: "sample_author_3",
    displayName: "M. Lindqvist (Sample)",
    affiliation: "Independent Essayist",
    bio: "Sample literary author profile for essays and humanities collections.",
    discipline: "Philosophy & Essays",
    isSample: true,
    updatedAt: SEED_TIME
  }
];

// server.ts
dotenv.config();
var PORT = Number(process.env.PORT || 3e3);
var PRIVATE_UPLOADS_DIR = path.resolve(process.cwd(), ".private_uploads");
var DATA_DIR = path.resolve(process.cwd(), ".data");
var SANDBOX_DB_PATH = path.join(DATA_DIR, "sandbox-db.json");
var CONTACT_LOG_PATH = path.join(DATA_DIR, "contact-inquiries.json");
fs.mkdirSync(PRIVATE_UPLOADS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
function createInitialSandboxDb() {
  const now = "2026-10-18T09:00:00.000Z";
  const users = [
    {
      uid: "sandbox_author",
      email: "author.sample@griotsbooks.example",
      displayName: "Elena Rostova (Sample Author)",
      roles: ["author"],
      accountStatus: "active",
      affiliation: "Independent Writer (Sample)",
      bio: "Sample author account for testing manuscript submission and revisions.",
      country: "United Kingdom",
      createdAt: now,
      updatedAt: now
    },
    {
      uid: "sandbox_author_2",
      email: "other.sample@griotsbooks.example",
      displayName: "Marcus Chen (Sample Author 2)",
      roles: ["author"],
      accountStatus: "active",
      affiliation: "Pacific Institute (Sample)",
      bio: "Second sample author used to verify cross-author access isolation.",
      country: "Canada",
      createdAt: now,
      updatedAt: now
    },
    {
      uid: "sandbox_researcher",
      email: "researcher.sample@griotsbooks.example",
      displayName: "Dr. Amara Okafor (Sample Researcher)",
      roles: ["researcher", "author"],
      accountStatus: "active",
      affiliation: "Department of Environmental Policy (Sample)",
      orcid: "0000-0002-1825-0097",
      bio: "Sample academic researcher profile.",
      country: "Nigeria",
      createdAt: now,
      updatedAt: now
    },
    {
      uid: "sandbox_editor",
      email: "editor.sample@griotsbooks.example",
      displayName: "Clara Holloway (Sample Editor)",
      roles: ["editor", "managing_editor"],
      accountStatus: "active",
      affiliation: "Editorial Department",
      bio: "Sample senior editor profile.",
      country: "United States",
      createdAt: now,
      updatedAt: now
    },
    {
      uid: "sandbox_reviewer",
      email: "reviewer.sample@griotsbooks.example",
      displayName: "Dr. Samuel Adeyemi (Sample Peer Reviewer)",
      roles: ["reviewer"],
      accountStatus: "active",
      affiliation: "West African Architectural Archive (Sample)",
      orcid: "0000-0003-4198-2241",
      bio: "External architectural history and material culture peer reviewer.",
      country: "Ghana",
      createdAt: now,
      updatedAt: now
    },
    {
      uid: "sandbox_admin",
      email: "admin.sample@griotsbooks.example",
      displayName: "Arthur Pendelton (Sample Admin & Manager)",
      roles: ["publishing_manager", "platform_admin", "super_admin"],
      accountStatus: "active",
      affiliation: "Executive Publishing Office",
      bio: "Sample publishing manager and platform administrator.",
      country: "United Kingdom",
      createdAt: now,
      updatedAt: now
    }
  ];
  const sampleManuscriptPrivate = {
    id: "ms_sample_private_2",
    referenceNumber: "MS-2026-0102",
    authorId: "sandbox_author_2",
    authorName: "Marcus Chen (Sample Author 2)",
    title: "Coastal Infrastructure Resilience (Sample Private Submission)",
    subtitle: "Confidential draft belonging to Author 2",
    abstract: "Sample private submission used to verify that Author 1 cannot view Author 2 manuscripts.",
    publicationType: "book",
    category: "Engineering & Policy",
    discipline: "Civil Engineering",
    language: "English",
    keywords: ["coastal", "resilience", "sample"],
    wordCount: 48e3,
    pageCount: 210,
    requestedServices: ["srv_eval", "srv_copyedit"],
    publicationPreference: "both",
    status: "under_initial_review",
    assignedEditorId: "sandbox_editor",
    assignedEditorName: "Clara Holloway (Sample Editor)",
    declarationsAccepted: true,
    currentVersionNumber: 1,
    isSample: true,
    createdAt: now,
    updatedAt: now
  };
  const sampleAuthorManuscripts = [
    {
      id: "ms_sample_author_review",
      referenceNumber: "MS-2026-0101",
      authorId: "sandbox_author",
      authorName: "Elena Rostova (Sample Author)",
      title: "Civic Architecture & Timber Commons (Sample)",
      subtitle: "Regional Typologies in Northern Europe",
      abstract: "Sample book manuscript currently undergoing initial editorial screening and reader assessment.",
      publicationType: "book",
      category: "Architecture & Design",
      discipline: "Architectural History",
      language: "English",
      keywords: ["timber", "civic architecture", "sample"],
      wordCount: 54e3,
      pageCount: 228,
      requestedServices: ["srv_eval", "srv_copyedit"],
      publicationPreference: "both",
      status: "under_initial_review",
      assignedEditorId: "sandbox_editor",
      assignedEditorName: "Clara Holloway (Sample Editor)",
      assignedReviewerIds: ["sandbox_reviewer"],
      declarationsAccepted: true,
      currentVersionNumber: 1,
      isSample: true,
      createdAt: now,
      updatedAt: "2026-10-24T14:20:00.000Z"
    },
    {
      id: "ms_sample_author_revision",
      referenceNumber: "MS-2026-0103",
      authorId: "sandbox_author",
      authorName: "Elena Rostova (Sample Author)",
      title: "Urban Acoustic Ecology Field Notes (Sample)",
      subtitle: "Soundscapes of Post-Industrial Riverfronts",
      abstract: "Sample general article awaiting minor methodology clarifications requested by the editorial board.",
      publicationType: "general_article",
      category: "Urban Studies",
      discipline: "Environmental Humanities",
      language: "English",
      keywords: ["acoustics", "urban ecology", "sample"],
      wordCount: 4200,
      pageCount: 16,
      requestedServices: ["srv_copyedit"],
      publicationPreference: "digital_only",
      status: "author_revision_required",
      assignedEditorId: "sandbox_editor",
      assignedEditorName: "Clara Holloway (Sample Editor)",
      declarationsAccepted: true,
      currentVersionNumber: 1,
      isSample: true,
      createdAt: now,
      updatedAt: "2026-10-28T09:45:00.000Z"
    },
    {
      id: "ms_sample_author_accepted",
      referenceNumber: "MS-2026-0104",
      authorId: "sandbox_author",
      authorName: "Elena Rostova (Sample Author)",
      title: "Independent Press Stewardship & Archival Craft (Sample)",
      subtitle: "Monograph Production Guide",
      abstract: "Sample accepted manuscript ready for catalogue release after final proof approval.",
      publicationType: "book",
      category: "Publishing Practice",
      discipline: "Editorial Studies",
      language: "English",
      keywords: ["publishing", "archival", "sample"],
      wordCount: 38500,
      pageCount: 164,
      requestedServices: ["srv_formatting", "srv_cover"],
      publicationPreference: "both",
      status: "approved_for_publication",
      assignedEditorId: "sandbox_editor",
      assignedEditorName: "Clara Holloway (Sample Editor)",
      declarationsAccepted: true,
      currentVersionNumber: 2,
      isSample: true,
      createdAt: now,
      updatedAt: "2026-11-04T16:10:00.000Z"
    },
    {
      id: "ms_sample_author_draft",
      referenceNumber: "MS-2026-0105",
      authorId: "sandbox_author",
      authorName: "Elena Rostova (Sample Author)",
      title: "Notes on Hand-Sewn Archival Bindings (Sample)",
      subtitle: "Working Draft",
      abstract: "Unsubmitted draft manuscript demonstrating resumable wizard state and initial Draft progress tracking.",
      publicationType: "general_article",
      category: "Book Arts",
      discipline: "Material Culture",
      language: "English",
      keywords: ["bookbinding", "craft", "sample"],
      wordCount: 2800,
      pageCount: 11,
      requestedServices: [],
      publicationPreference: "digital_only",
      status: "draft",
      declarationsAccepted: false,
      currentVersionNumber: 0,
      isSample: true,
      createdAt: now,
      updatedAt: "2026-11-10T11:30:00.000Z"
    }
  ];
  return {
    settings: { ...DEFAULT_PLATFORM_SETTINGS },
    users,
    publicProfiles: [...SAMPLE_PUBLIC_AUTHORS],
    manuscripts: [...sampleAuthorManuscripts, sampleManuscriptPrivate],
    versions: [],
    comments: [
      {
        id: "cmt_sample_internal",
        manuscriptId: "ms_sample_private_2",
        manuscriptAuthorId: "sandbox_author_2",
        authorId: "sandbox_editor",
        authorName: "Clara Holloway (Sample Editor)",
        authorRole: "managing_editor",
        visibility: "internal_editorial",
        commentType: "editorial_note",
        body: "Internal note: verify engineering appendix figures before assigning copyeditor.",
        createdAt: now
      },
      {
        id: "cmt_sample_author_rev",
        manuscriptId: "ms_sample_author_revision",
        manuscriptAuthorId: "sandbox_author",
        authorId: "sandbox_editor",
        authorName: "Clara Holloway (Sample Editor)",
        authorRole: "managing_editor",
        visibility: "author_visible",
        commentType: "revision_request",
        body: "Please expand Section 2 with recording site coordinates and upload your revised manuscript.",
        createdAt: "2026-10-28T09:45:00.000Z"
      }
    ],
    history: [
      {
        id: "hist_sample_1",
        manuscriptId: "ms_sample_private_2",
        manuscriptAuthorId: "sandbox_author_2",
        actorId: "sandbox_author_2",
        actorName: "Marcus Chen (Sample Author 2)",
        action: "Submitted manuscript",
        fromStatus: "draft",
        toStatus: "submitted",
        details: "Initial sample submission MS-2026-0102",
        createdAt: now
      },
      {
        id: "hist_sample_author_1",
        manuscriptId: "ms_sample_author_review",
        manuscriptAuthorId: "sandbox_author",
        actorId: "sandbox_editor",
        actorName: "Clara Holloway (Sample Editor)",
        action: "Status changed to under initial review",
        fromStatus: "submitted",
        toStatus: "under_initial_review",
        details: "Assigned to editorial screening.",
        createdAt: "2026-10-24T14:20:00.000Z"
      },
      {
        id: "hist_sample_author_2",
        manuscriptId: "ms_sample_author_revision",
        manuscriptAuthorId: "sandbox_author",
        actorId: "sandbox_editor",
        actorName: "Clara Holloway (Sample Editor)",
        action: "Requested author revision",
        fromStatus: "under_initial_review",
        toStatus: "author_revision_required",
        details: "Minor methodological clarifications requested before copyediting.",
        createdAt: "2026-10-28T09:45:00.000Z"
      },
      {
        id: "hist_sample_author_3",
        manuscriptId: "ms_sample_author_accepted",
        manuscriptAuthorId: "sandbox_author",
        actorId: "sandbox_author",
        actorName: "Elena Rostova (Sample Author)",
        action: "Approved final proof",
        fromStatus: "awaiting_proof_approval",
        toStatus: "approved_for_publication",
        details: "Final formatted proof approved and queued for publication release.",
        createdAt: "2026-11-04T16:10:00.000Z"
      }
    ],
    reviews: [
      {
        id: "rev_sandbox_editor_ms1",
        manuscriptId: "ms_sample_author_review",
        manuscriptAuthorId: "sandbox_author",
        reviewerId: "sandbox_editor",
        reviewerName: "Clara Holloway (Sample Editor)",
        reviewerAffiliation: "Editorial Department",
        recommendation: "minor_revision",
        rubricScores: {
          originality: 5,
          rigor: 4,
          clarity: 4,
          citations: 4
        },
        overallScore: 4.3,
        summaryFeedback: "Strong archival synthesis of Northern European timber civic structures. Minor structural clarifications around regional zoning timelines will strengthen Chapter 3.",
        confidentialEditorNote: "Recommend inviting Dr. Adeyemi for comparative structural typology validation.",
        annotations: [
          {
            id: "ann_seed_1",
            section: "title_abstract",
            locationRef: "Abstract p. 1",
            severity: "commendation",
            comment: "Concise framing of the civic timber commons thesis and geographic scope."
          },
          {
            id: "ann_seed_2",
            section: "methodology",
            locationRef: "Section 2.3",
            severity: "minor_suggestion",
            comment: "Clarify archival sampling criteria for post-1920 municipal guild ledgers."
          }
        ],
        status: "submitted",
        createdAt: "2026-10-25T10:15:00.000Z",
        updatedAt: "2026-10-25T10:15:00.000Z"
      }
    ],
    services: [...DEFAULT_SERVICES],
    quotations: [],
    journals: [...SAMPLE_JOURNALS],
    publications: [...SAMPLE_PUBLICATIONS],
    notifications: [],
    auditLogs: [
      {
        id: "log_init_1",
        actorId: "sandbox_admin",
        actorName: "Arthur Pendelton (Sample Admin & Manager)",
        action: "initialize_sandbox",
        targetType: "settings",
        targetId: "global",
        summary: "Initialized Phase 1 evaluation sandbox with clearly labelled sample records.",
        createdAt: now
      }
    ]
  };
}
function loadSandboxDb() {
  if (!fs.existsSync(SANDBOX_DB_PATH)) {
    const initial = createInitialSandboxDb();
    fs.writeFileSync(SANDBOX_DB_PATH, JSON.stringify(initial, null, 2), "utf-8");
    return initial;
  }
  try {
    const raw = fs.readFileSync(SANDBOX_DB_PATH, "utf-8");
    const parsed = JSON.parse(raw);
    let migrated = false;
    const defaults = createInitialSandboxDb();
    if (!Array.isArray(parsed.reviews)) {
      parsed.reviews = defaults.reviews;
      migrated = true;
    }
    if (!parsed.users.some((u) => u.uid === "sandbox_reviewer")) {
      const reviewerUser = defaults.users.find((u) => u.uid === "sandbox_reviewer");
      if (reviewerUser) {
        parsed.users.push(reviewerUser);
        migrated = true;
      }
    }
    const sampleMs = parsed.manuscripts.find((m) => m.id === "ms_sample_author_review");
    if (sampleMs && !Array.isArray(sampleMs.assignedReviewerIds)) {
      sampleMs.assignedReviewerIds = ["sandbox_reviewer"];
      migrated = true;
    }
    if (migrated) {
      fs.writeFileSync(SANDBOX_DB_PATH, JSON.stringify(parsed, null, 2), "utf-8");
    }
    return parsed;
  } catch {
    const initial = createInitialSandboxDb();
    fs.writeFileSync(SANDBOX_DB_PATH, JSON.stringify(initial, null, 2), "utf-8");
    return initial;
  }
}
function saveSandboxDb(dbState) {
  fs.writeFileSync(SANDBOX_DB_PATH, JSON.stringify(dbState, null, 2), "utf-8");
}
function loadFirebaseConfig() {
  try {
    const cfgPath = path.resolve(process.cwd(), "firebase-applet-config.json");
    if (fs.existsSync(cfgPath)) {
      return JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
    }
  } catch {
  }
  return {};
}
async function verifyFirestoreAccessWithUserToken(bearerToken, manuscriptId) {
  const cfg = loadFirebaseConfig();
  if (!cfg.projectId || !cfg.firestoreDatabaseId) {
    return { ok: false };
  }
  const url = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/${cfg.firestoreDatabaseId}/documents/manuscripts/${encodeURIComponent(manuscriptId)}`;
  try {
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${bearerToken}` }
    });
    if (!resp.ok) return { ok: false };
    const parts = bearerToken.split(".");
    let uid;
    if (parts.length === 3) {
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8"));
      uid = payload.user_id || payload.sub;
    }
    return { ok: true, uid };
  } catch {
    return { ok: false };
  }
}
var upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }
});
function createId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}
async function startServer() {
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  app.post("/api/files/upload", upload.single("file"), async (req, res) => {
    const file = req.file;
    const manuscriptId = String(req.body?.manuscriptId || "").trim();
    if (!file || !manuscriptId || !/^[a-zA-Z0-9_-]{1,128}$/.test(manuscriptId)) {
      res.status(400).json({ error: "Valid manuscriptId and file are required." });
      return;
    }
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) {
      res.status(401).json({ error: "Authentication token required for private manuscript upload." });
      return;
    }
    const token = authHeader.slice(7);
    const access = await verifyFirestoreAccessWithUserToken(token, manuscriptId);
    if (!access.ok) {
      res.status(403).json({ error: "Forbidden: You are not authorized to upload files to this manuscript." });
      return;
    }
    const validation = validateFileUploadMeta({
      name: file.originalname,
      type: file.mimetype,
      size: file.size
    });
    if (!validation.valid) {
      res.status(400).json({ error: validation.error });
      return;
    }
    const sha256 = crypto.createHash("sha256").update(file.buffer).digest("hex");
    const safeExt = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, "");
    const storageKey = `${manuscriptId}__${Date.now()}_${crypto.randomBytes(6).toString("hex")}${safeExt}`;
    fs.writeFileSync(path.join(PRIVATE_UPLOADS_DIR, storageKey), file.buffer);
    res.json({
      storageKey,
      sha256,
      sizeBytes: file.size,
      mimeType: file.mimetype || "application/octet-stream",
      fileName: path.basename(file.originalname)
    });
  });
  app.get("/api/files/download/:manuscriptId/:storageKey", async (req, res) => {
    const manuscriptId = String(req.params.manuscriptId || "");
    const storageKey = path.basename(String(req.params.storageKey || ""));
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(manuscriptId) || !storageKey.startsWith(`${manuscriptId}__`)) {
      res.status(400).json({ error: "Invalid file request." });
      return;
    }
    const authHeader = req.headers.authorization;
    const sandboxUid = String(req.headers["x-sandbox-uid"] || req.query.sandboxUid || "");
    let authorized = false;
    if (authHeader?.startsWith("Bearer ")) {
      const check = await verifyFirestoreAccessWithUserToken(authHeader.slice(7), manuscriptId);
      authorized = check.ok;
    } else if (sandboxUid) {
      const dbState = loadSandboxDb();
      const actor = dbState.users.find((u) => u.uid === sandboxUid);
      const ms = dbState.manuscripts.find((m) => m.id === manuscriptId);
      if (actor && ms && canViewManuscript(actor, ms)) {
        authorized = true;
      }
    }
    if (!authorized) {
      res.status(403).json({ error: "Forbidden: Private manuscript files require authorized access." });
      return;
    }
    const fullPath = path.join(PRIVATE_UPLOADS_DIR, storageKey);
    if (!fs.existsSync(fullPath)) {
      res.status(404).json({ error: "File version not found in private storage." });
      return;
    }
    res.download(fullPath, storageKey.replace(`${manuscriptId}__`, "manuscript_"));
  });
  const getSandboxActor = (req) => {
    const uid = String(req.headers["x-sandbox-uid"] || "");
    if (!uid) return null;
    const dbState = loadSandboxDb();
    return dbState.users.find((u) => u.uid === uid) || null;
  };
  const requireSandboxActor = (req, res) => {
    const actor = getSandboxActor(req);
    if (!actor) {
      res.status(401).json({ error: "Authentication required." });
      return null;
    }
    if (actor.accountStatus === "suspended") {
      res.status(403).json({ error: "Account is suspended." });
      return null;
    }
    return actor;
  };
  app.get("/api/sandbox/settings", (_req, res) => {
    res.json(loadSandboxDb().settings);
  });
  app.put("/api/sandbox/settings", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    if (!canAccessAdminConsole(actor)) {
      res.status(403).json({ error: "Forbidden: Platform Admin role required." });
      return;
    }
    const dbState = loadSandboxDb();
    dbState.settings = {
      ...dbState.settings,
      ...req.body,
      id: "global",
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    dbState.auditLogs.unshift({
      id: createId("log"),
      actorId: actor.uid,
      actorName: actor.displayName,
      action: "update_settings",
      targetType: "settings",
      targetId: "global",
      summary: `Updated platform settings (${dbState.settings.platformName})`,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    saveSandboxDb(dbState);
    res.json(dbState.settings);
  });
  app.get("/api/sandbox/publications/public", (_req, res) => {
    const dbState = loadSandboxDb();
    res.json(dbState.publications.filter((p) => p.releaseStatus === "published"));
  });
  app.get("/api/sandbox/publications/:id", (req, res) => {
    const dbState = loadSandboxDb();
    const pub = dbState.publications.find((p) => p.id === req.params.id);
    if (!pub) {
      res.status(404).json({ error: "Publication not found." });
      return;
    }
    if (pub.releaseStatus !== "published") {
      const actor = getSandboxActor(req);
      if (!actor || !canReleasePublication(actor) && actor.uid !== pub.authorId) {
        res.status(403).json({ error: "Unpublished records are not publicly accessible." });
        return;
      }
    }
    res.json(pub);
  });
  app.get("/api/sandbox/publications", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    if (!canReleasePublication(actor) && !canAccessAdminConsole(actor)) {
      res.status(403).json({ error: "Forbidden: Publishing Manager permissions required." });
      return;
    }
    res.json(loadSandboxDb().publications);
  });
  app.post("/api/sandbox/publications", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    if (!canReleasePublication(actor)) {
      res.status(403).json({ error: "Forbidden: Only Publishing Managers or Admins can release publications." });
      return;
    }
    const dbState = loadSandboxDb();
    const input = req.body;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const id = input.id || createId("pub");
    const idx = dbState.publications.findIndex((p) => p.id === id);
    const existing = idx >= 0 ? dbState.publications[idx] : void 0;
    const releaseStatus = input.releaseStatus || "approved";
    const record = {
      id,
      manuscriptId: input.manuscriptId ?? existing?.manuscriptId,
      authorId: input.authorId ?? existing?.authorId ?? actor.uid,
      authorName: input.authorName ?? existing?.authorName ?? actor.displayName,
      title: input.title,
      subtitle: input.subtitle ?? existing?.subtitle ?? "",
      abstract: input.abstract ?? existing?.abstract ?? "",
      publicationType: input.publicationType ?? existing?.publicationType ?? "book",
      category: input.category ?? existing?.category ?? "General",
      format: input.format ?? existing?.format ?? "digital",
      accessType: input.accessType ?? existing?.accessType ?? "free",
      price: Number(input.price ?? existing?.price ?? 0),
      currency: input.currency ?? existing?.currency ?? "USD",
      isbn: input.isbn ?? existing?.isbn ?? "",
      issn: input.issn ?? existing?.issn ?? "",
      doi: input.doi ?? existing?.doi ?? "",
      identifierStatus: input.identifierStatus ?? existing?.identifierStatus ?? "unassigned",
      coverUrl: input.coverUrl ?? existing?.coverUrl ?? ASSET_FALLBACK_COVER,
      excerpt: input.excerpt ?? existing?.excerpt ?? "",
      releaseStatus,
      isSample: input.isSample ?? existing?.isSample ?? false,
      publishedAt: releaseStatus === "published" ? existing?.publishedAt || now : existing?.publishedAt,
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };
    if (idx >= 0) dbState.publications[idx] = record;
    else dbState.publications.unshift(record);
    if (record.manuscriptId && releaseStatus === "published") {
      const msIdx = dbState.manuscripts.findIndex((m) => m.id === record.manuscriptId);
      if (msIdx >= 0) {
        dbState.manuscripts[msIdx].status = "published";
        dbState.manuscripts[msIdx].updatedAt = now;
      }
    }
    dbState.auditLogs.unshift({
      id: createId("log"),
      actorId: actor.uid,
      actorName: actor.displayName,
      action: releaseStatus === "published" ? "release_publication" : "save_publication",
      targetType: "publications",
      targetId: id,
      summary: `${releaseStatus === "published" ? "Released" : "Updated"} publication "${record.title}"`,
      createdAt: now
    });
    saveSandboxDb(dbState);
    res.json(record);
  });
  app.get("/api/sandbox/services", (_req, res) => {
    res.json(loadSandboxDb().services);
  });
  app.post("/api/sandbox/services", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    if (!canAccessAdminConsole(actor)) {
      res.status(403).json({ error: "Forbidden: Only administrators can create or edit services." });
      return;
    }
    const dbState = loadSandboxDb();
    const input = req.body;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const id = input.id || createId("srv");
    const idx = dbState.services.findIndex((s) => s.id === id);
    const existing = idx >= 0 ? dbState.services[idx] : void 0;
    const saved = {
      id,
      name: input.name.trim(),
      description: input.description || existing?.description || "Professional publishing service.",
      category: input.category || existing?.category || "Manuscript Evaluation",
      pricingMethod: input.pricingMethod || existing?.pricingMethod || "flat_fee",
      basePrice: Number(input.basePrice ?? existing?.basePrice ?? 0),
      currency: input.currency || existing?.currency || "USD",
      estimatedTurnaround: input.estimatedTurnaround ?? existing?.estimatedTurnaround ?? "7-10 business days",
      requirements: input.requirements ?? existing?.requirements ?? "",
      active: input.active ?? existing?.active ?? true,
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };
    if (idx >= 0) dbState.services[idx] = saved;
    else dbState.services.push(saved);
    dbState.auditLogs.unshift({
      id: createId("log"),
      actorId: actor.uid,
      actorName: actor.displayName,
      action: idx >= 0 ? "update_service" : "create_service",
      targetType: "services",
      targetId: id,
      summary: `${idx >= 0 ? "Updated" : "Created"} publishing service "${saved.name}"`,
      createdAt: now
    });
    saveSandboxDb(dbState);
    res.json(saved);
  });
  app.get("/api/sandbox/journals", (_req, res) => {
    res.json(loadSandboxDb().journals.filter((j) => j.active));
  });
  app.post("/api/sandbox/journals", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    if (!canAccessAdminConsole(actor)) {
      res.status(403).json({ error: "Forbidden: Admin permissions required." });
      return;
    }
    const dbState = loadSandboxDb();
    const input = req.body;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const id = input.id || createId("jrn");
    const idx = dbState.journals.findIndex((j) => j.id === id);
    const existing = idx >= 0 ? dbState.journals[idx] : void 0;
    const saved = {
      id,
      title: input.title,
      issn: input.issn ?? existing?.issn ?? "",
      identifierStatus: input.identifierStatus ?? existing?.identifierStatus ?? "unassigned",
      description: input.description ?? existing?.description ?? "",
      discipline: input.discipline || existing?.discipline || "Interdisciplinary",
      reviewModel: input.reviewModel || existing?.reviewModel || "double_anonymous",
      editorInChief: input.editorInChief ?? existing?.editorInChief ?? "",
      sections: input.sections ?? existing?.sections ?? ["Research Articles"],
      active: input.active ?? existing?.active ?? true,
      isSample: input.isSample ?? existing?.isSample ?? false,
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };
    if (idx >= 0) dbState.journals[idx] = saved;
    else dbState.journals.push(saved);
    saveSandboxDb(dbState);
    res.json(saved);
  });
  app.get("/api/sandbox/authors/public", (_req, res) => {
    res.json(loadSandboxDb().publicProfiles);
  });
  app.get("/api/sandbox/users", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    if (!canAccessAdminConsole(actor) && !canAccessEditorialWorkspace(actor)) {
      res.status(403).json({ error: "Forbidden: Admin or editorial staff access required." });
      return;
    }
    res.json(loadSandboxDb().users);
  });
  app.get("/api/sandbox/users/:uid", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    if (actor.uid !== req.params.uid && !canAccessAdminConsole(actor) && !canAccessEditorialWorkspace(actor)) {
      res.status(403).json({ error: "Forbidden: Cannot view another user profile." });
      return;
    }
    const user = loadSandboxDb().users.find((u) => u.uid === req.params.uid);
    if (!user) {
      res.status(404).json({ error: "User not found." });
      return;
    }
    res.json(user);
  });
  app.put("/api/sandbox/users/:uid", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    if (actor.uid !== req.params.uid && !canAccessAdminConsole(actor)) {
      res.status(403).json({ error: "Forbidden: Cannot modify another user profile." });
      return;
    }
    const dbState = loadSandboxDb();
    const idx = dbState.users.findIndex((u) => u.uid === req.params.uid);
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const incoming = req.body;
    if (idx < 0) {
      const newProfile = {
        uid: req.params.uid,
        email: incoming.email || `${req.params.uid}@example.com`,
        displayName: incoming.displayName || "Registered Author",
        roles: ["author"],
        accountStatus: "active",
        affiliation: incoming.affiliation || "",
        orcid: incoming.orcid || "",
        bio: incoming.bio || "",
        country: incoming.country || "",
        createdAt: now,
        updatedAt: now
      };
      dbState.users.push(newProfile);
      dbState.publicProfiles.push({
        uid: newProfile.uid,
        displayName: newProfile.displayName,
        affiliation: newProfile.affiliation,
        bio: newProfile.bio,
        orcid: newProfile.orcid,
        isSample: true,
        updatedAt: now
      });
      saveSandboxDb(dbState);
      res.json(newProfile);
      return;
    }
    const existing = dbState.users[idx];
    const updated = {
      ...existing,
      displayName: incoming.displayName ?? existing.displayName,
      affiliation: incoming.affiliation ?? existing.affiliation,
      orcid: incoming.orcid ?? existing.orcid,
      bio: incoming.bio ?? existing.bio,
      country: incoming.country ?? existing.country,
      updatedAt: now
    };
    dbState.users[idx] = updated;
    const pubIdx = dbState.publicProfiles.findIndex((p) => p.uid === updated.uid);
    const pubEntry = {
      uid: updated.uid,
      displayName: updated.displayName,
      affiliation: updated.affiliation,
      bio: updated.bio,
      orcid: updated.orcid,
      isSample: true,
      updatedAt: now
    };
    if (pubIdx >= 0) dbState.publicProfiles[pubIdx] = pubEntry;
    else dbState.publicProfiles.push(pubEntry);
    saveSandboxDb(dbState);
    res.json(updated);
  });
  app.patch("/api/sandbox/users/:uid/roles", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    if (!canAccessAdminConsole(actor)) {
      res.status(403).json({ error: "Forbidden: Only administrators can assign roles." });
      return;
    }
    const dbState = loadSandboxDb();
    const idx = dbState.users.findIndex((u) => u.uid === req.params.uid);
    if (idx < 0) {
      res.status(404).json({ error: "User not found." });
      return;
    }
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const updates = req.body;
    dbState.users[idx] = {
      ...dbState.users[idx],
      roles: updates.roles,
      accountStatus: updates.accountStatus,
      updatedAt: now
    };
    dbState.auditLogs.unshift({
      id: createId("log"),
      actorId: actor.uid,
      actorName: actor.displayName,
      action: "update_user_roles",
      targetType: "users",
      targetId: req.params.uid,
      summary: `Updated roles for ${dbState.users[idx].displayName} to [${updates.roles.join(", ")}]`,
      createdAt: now
    });
    saveSandboxDb(dbState);
    res.json(dbState.users[idx]);
  });
  app.get("/api/sandbox/manuscripts", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    const dbState = loadSandboxDb();
    const list = canAccessEditorialWorkspace(actor) ? dbState.manuscripts : dbState.manuscripts.filter((m) => canViewManuscript(actor, m));
    res.json([...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
  });
  app.get("/api/sandbox/manuscripts/:id", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    const dbState = loadSandboxDb();
    const ms = dbState.manuscripts.find((m) => m.id === req.params.id);
    if (!ms) {
      res.status(404).json({ error: "Manuscript not found." });
      return;
    }
    if (!canViewManuscript(actor, ms)) {
      res.status(403).json({ error: "Forbidden: You are not authorized to access this manuscript." });
      return;
    }
    res.json(ms);
  });
  app.post("/api/sandbox/manuscripts", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    const dbState = loadSandboxDb();
    const { manuscript, actionLabel } = req.body;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const id = manuscript.id || createId("ms");
    const idx = dbState.manuscripts.findIndex((m) => m.id === id);
    if (idx >= 0) {
      const existing = dbState.manuscripts[idx];
      if (!canViewManuscript(actor, existing)) {
        res.status(403).json({ error: "Forbidden: Cannot edit another author manuscript." });
        return;
      }
      if (!canAccessEditorialWorkspace(actor) && !["draft", "submitted", "author_revision_required"].includes(existing.status)) {
        res.status(403).json({ error: "Manuscript cannot be edited in its current editorial stage." });
        return;
      }
      const nextStatus = canAccessEditorialWorkspace(actor) ? manuscript.status : manuscript.status === "submitted" || manuscript.status === "draft" ? manuscript.status : existing.status;
      const updated = {
        ...existing,
        ...manuscript,
        id,
        authorId: existing.authorId,
        referenceNumber: existing.referenceNumber,
        status: nextStatus,
        createdAt: existing.createdAt,
        updatedAt: now
      };
      dbState.manuscripts[idx] = updated;
      dbState.history.unshift({
        id: createId("hist"),
        manuscriptId: id,
        manuscriptAuthorId: existing.authorId,
        actorId: actor.uid,
        actorName: actor.displayName,
        action: actionLabel || "Updated manuscript",
        fromStatus: existing.status,
        toStatus: updated.status,
        details: `${actionLabel} (${updated.referenceNumber})`,
        createdAt: now
      });
      saveSandboxDb(dbState);
      res.json(updated);
      return;
    }
    const safeStatus = manuscript.status === "submitted" ? "submitted" : "draft";
    const created = {
      ...manuscript,
      id,
      authorId: actor.uid,
      authorName: manuscript.authorName || actor.displayName,
      status: safeStatus,
      isSample: true,
      createdAt: now,
      updatedAt: now
    };
    dbState.manuscripts.unshift(created);
    dbState.history.unshift({
      id: createId("hist"),
      manuscriptId: id,
      manuscriptAuthorId: actor.uid,
      actorId: actor.uid,
      actorName: actor.displayName,
      action: actionLabel || (safeStatus === "submitted" ? "Submitted manuscript" : "Saved draft"),
      fromStatus: "",
      toStatus: safeStatus,
      details: `${created.referenceNumber} \u2014 ${created.title}`,
      createdAt: now
    });
    if (safeStatus === "submitted") {
      dbState.notifications.unshift({
        id: createId("ntf"),
        userId: "sandbox_editor",
        title: `New submission ${created.referenceNumber}`,
        message: `${actor.displayName} submitted "${created.title}" for editorial review.`,
        link: `/editorial/manuscripts/${id}`,
        read: false,
        createdAt: now
      });
    }
    dbState.auditLogs.unshift({
      id: createId("log"),
      actorId: actor.uid,
      actorName: actor.displayName,
      action: actionLabel || "create_manuscript",
      targetType: "manuscripts",
      targetId: id,
      summary: `Created manuscript ${created.referenceNumber} (${safeStatus})`,
      createdAt: now
    });
    saveSandboxDb(dbState);
    res.json(created);
  });
  app.get("/api/sandbox/manuscripts/:id/versions", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    const dbState = loadSandboxDb();
    const ms = dbState.manuscripts.find((m) => m.id === req.params.id);
    if (!ms || !canViewManuscript(actor, ms)) {
      res.status(403).json({ error: "Forbidden." });
      return;
    }
    const versions = dbState.versions.filter((v) => v.manuscriptId === req.params.id).sort((a, b) => b.versionNumber - a.versionNumber);
    res.json(versions);
  });
  app.post("/api/sandbox/files/upload", upload.single("file"), (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    const file = req.file;
    const manuscriptId = String(req.body?.manuscriptId || "").trim();
    const notes = String(req.body?.notes || "").trim();
    if (!file || !manuscriptId) {
      res.status(400).json({ error: "Manuscript ID and document file are required." });
      return;
    }
    const dbState = loadSandboxDb();
    const msIdx = dbState.manuscripts.findIndex((m) => m.id === manuscriptId);
    if (msIdx < 0) {
      res.status(404).json({ error: "Manuscript not found." });
      return;
    }
    const ms = dbState.manuscripts[msIdx];
    if (ms.authorId !== actor.uid && !canAccessEditorialWorkspace(actor)) {
      res.status(403).json({ error: "Forbidden: Only the owning author or editorial staff can upload versions." });
      return;
    }
    const validation = validateFileUploadMeta({
      name: file.originalname,
      type: file.mimetype,
      size: file.size
    });
    if (!validation.valid) {
      res.status(400).json({ error: validation.error });
      return;
    }
    const sha256 = crypto.createHash("sha256").update(file.buffer).digest("hex");
    const safeExt = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, "");
    const storageKey = `${manuscriptId}__${Date.now()}_${crypto.randomBytes(6).toString("hex")}${safeExt}`;
    fs.writeFileSync(path.join(PRIVATE_UPLOADS_DIR, storageKey), file.buffer);
    const existingVersions = dbState.versions.filter((v) => v.manuscriptId === manuscriptId);
    const nextVersion = existingVersions.length > 0 ? Math.max(...existingVersions.map((v) => v.versionNumber)) + 1 : 1;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const versionRecord = {
      id: createId("ver"),
      manuscriptId,
      manuscriptAuthorId: ms.authorId,
      versionNumber: nextVersion,
      fileName: path.basename(file.originalname),
      mimeType: file.mimetype || "application/octet-stream",
      sizeBytes: file.size,
      storageKey,
      sha256,
      uploadedBy: actor.uid,
      uploadedByName: actor.displayName,
      notes,
      createdAt: now
    };
    dbState.versions.unshift(versionRecord);
    dbState.manuscripts[msIdx].currentVersionNumber = nextVersion;
    dbState.manuscripts[msIdx].updatedAt = now;
    dbState.history.unshift({
      id: createId("hist"),
      manuscriptId,
      manuscriptAuthorId: ms.authorId,
      actorId: actor.uid,
      actorName: actor.displayName,
      action: `Uploaded document version v${nextVersion}`,
      details: `${versionRecord.fileName}${notes ? ` \u2014 ${notes}` : ""}`,
      createdAt: now
    });
    saveSandboxDb(dbState);
    res.json(versionRecord);
  });
  app.get("/api/sandbox/manuscripts/:id/comments", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    const dbState = loadSandboxDb();
    const ms = dbState.manuscripts.find((m) => m.id === req.params.id);
    if (!ms || !canAccessEditorialWorkspace(actor) && ms.authorId !== actor.uid) {
      res.status(403).json({ error: "Forbidden." });
      return;
    }
    const comments = dbState.comments.filter((c) => c.manuscriptId === req.params.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    res.json(filterVisibleComments(actor, comments));
  });
  app.post("/api/sandbox/manuscripts/:id/comments", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    const dbState = loadSandboxDb();
    const ms = dbState.manuscripts.find((m) => m.id === req.params.id);
    if (!ms || !canAccessEditorialWorkspace(actor) && ms.authorId !== actor.uid) {
      res.status(403).json({ error: "Forbidden." });
      return;
    }
    const input = req.body;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const visibility = canAccessEditorialWorkspace(actor) ? input.visibility : "author_visible";
    const created = {
      id: createId("cmt"),
      manuscriptId: ms.id,
      manuscriptAuthorId: ms.authorId,
      authorId: actor.uid,
      authorName: actor.displayName,
      authorRole: actor.roles[0] || "author",
      visibility,
      commentType: input.commentType || "assessment",
      body: input.body,
      createdAt: now
    };
    dbState.comments.unshift(created);
    if (visibility === "author_visible" && actor.uid !== ms.authorId) {
      dbState.notifications.unshift({
        id: createId("ntf"),
        userId: ms.authorId,
        title: `Editorial feedback on ${ms.referenceNumber}`,
        message: `${actor.displayName} posted feedback on "${ms.title}".`,
        link: `/dashboard/manuscripts/${ms.id}`,
        read: false,
        createdAt: now
      });
    }
    saveSandboxDb(dbState);
    res.json(created);
  });
  app.get("/api/sandbox/manuscripts/:id/history", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    const dbState = loadSandboxDb();
    const ms = dbState.manuscripts.find((m) => m.id === req.params.id);
    if (!ms || !canAccessEditorialWorkspace(actor) && ms.authorId !== actor.uid) {
      res.status(403).json({ error: "Forbidden." });
      return;
    }
    res.json(
      dbState.history.filter((h) => h.manuscriptId === req.params.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    );
  });
  app.post("/api/sandbox/manuscripts/:id/transition", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    const dbState = loadSandboxDb();
    const idx = dbState.manuscripts.findIndex((m) => m.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: "Manuscript not found." });
      return;
    }
    const ms = dbState.manuscripts[idx];
    const { nextStatus, note } = req.body;
    const check = canTransitionStatus(ms.status, nextStatus, ms.publicationType, actor, ms.authorId);
    if (!check.allowed) {
      res.status(403).json({ error: check.reason || "Transition not permitted." });
      return;
    }
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const prev = ms.status;
    dbState.manuscripts[idx] = { ...ms, status: nextStatus, updatedAt: now };
    dbState.history.unshift({
      id: createId("hist"),
      manuscriptId: ms.id,
      manuscriptAuthorId: ms.authorId,
      actorId: actor.uid,
      actorName: actor.displayName,
      action: "Status transition",
      fromStatus: prev,
      toStatus: nextStatus,
      details: note || `Moved from ${prev} to ${nextStatus}`,
      createdAt: now
    });
    if (actor.uid !== ms.authorId) {
      dbState.notifications.unshift({
        id: createId("ntf"),
        userId: ms.authorId,
        title: `Manuscript ${ms.referenceNumber} updated`,
        message: `Status changed to "${nextStatus.replace(/_/g, " ")}".${note ? ` ${note}` : ""}`,
        link: `/dashboard/manuscripts/${ms.id}`,
        read: false,
        createdAt: now
      });
    }
    dbState.auditLogs.unshift({
      id: createId("log"),
      actorId: actor.uid,
      actorName: actor.displayName,
      action: "transition_status",
      targetType: "manuscripts",
      targetId: ms.id,
      summary: `${ms.referenceNumber}: ${prev} -> ${nextStatus}`,
      createdAt: now
    });
    saveSandboxDb(dbState);
    res.json(dbState.manuscripts[idx]);
  });
  app.post("/api/sandbox/manuscripts/:id/assign-editor", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    if (!canAccessEditorialWorkspace(actor)) {
      res.status(403).json({ error: "Forbidden." });
      return;
    }
    const dbState = loadSandboxDb();
    const idx = dbState.manuscripts.findIndex((m) => m.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: "Manuscript not found." });
      return;
    }
    const { editorId, editorName } = req.body;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    dbState.manuscripts[idx] = {
      ...dbState.manuscripts[idx],
      assignedEditorId: editorId,
      assignedEditorName: editorName,
      updatedAt: now
    };
    dbState.history.unshift({
      id: createId("hist"),
      manuscriptId: dbState.manuscripts[idx].id,
      manuscriptAuthorId: dbState.manuscripts[idx].authorId,
      actorId: actor.uid,
      actorName: actor.displayName,
      action: "Editor assigned",
      details: `Assigned ${editorName} as handling editor.`,
      createdAt: now
    });
    saveSandboxDb(dbState);
    res.json(dbState.manuscripts[idx]);
  });
  app.get("/api/sandbox/reviewers", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    if (!canManageReviewers(actor)) {
      res.status(403).json({ error: "Forbidden: Editorial permissions required." });
      return;
    }
    const activeUsers = loadSandboxDb().users.filter((u) => u.accountStatus === "active").sort((a, b) => {
      const aRev = a.roles.includes("reviewer") ? 0 : 1;
      const bRev = b.roles.includes("reviewer") ? 0 : 1;
      if (aRev !== bRev) return aRev - bRev;
      return a.displayName.localeCompare(b.displayName);
    });
    res.json(activeUsers);
  });
  app.post("/api/sandbox/manuscripts/:id/assign-reviewers", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    if (!canManageReviewers(actor)) {
      res.status(403).json({ error: "Forbidden: Editorial permissions required." });
      return;
    }
    const dbState = loadSandboxDb();
    const idx = dbState.manuscripts.findIndex((m) => m.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: "Manuscript not found." });
      return;
    }
    const ms = dbState.manuscripts[idx];
    const incomingIds = Array.isArray(req.body?.reviewerIds) ? req.body.reviewerIds.filter((v) => typeof v === "string") : [];
    const cleanIds = Array.from(
      new Set(incomingIds.map((id) => id.trim()).filter((id) => id.length > 0 && id !== ms.authorId))
    ).slice(0, 15);
    const previous = new Set(ms.assignedReviewerIds || []);
    const newlyAdded = cleanIds.filter((id) => !previous.has(id));
    const now = (/* @__PURE__ */ new Date()).toISOString();
    dbState.manuscripts[idx] = {
      ...ms,
      assignedReviewerIds: cleanIds,
      updatedAt: now
    };
    dbState.history.unshift({
      id: createId("hist"),
      manuscriptId: ms.id,
      manuscriptAuthorId: ms.authorId,
      actorId: actor.uid,
      actorName: actor.displayName,
      action: "Peer reviewers updated",
      details: `Assigned ${cleanIds.length} peer reviewer${cleanIds.length === 1 ? "" : "s"}.`,
      createdAt: now
    });
    for (const reviewerId of newlyAdded) {
      dbState.notifications.unshift({
        id: createId("ntf"),
        userId: reviewerId,
        title: `Peer review assignment: ${ms.referenceNumber}`,
        message: `${actor.displayName} assigned you to peer review "${ms.title}".`,
        link: `/editorial/manuscripts/${ms.id}`,
        read: false,
        createdAt: now
      });
    }
    dbState.auditLogs.unshift({
      id: createId("log"),
      actorId: actor.uid,
      actorName: actor.displayName,
      action: "assign_reviewers",
      targetType: "manuscripts",
      targetId: ms.id,
      summary: `Updated assigned reviewers (${cleanIds.length}) for ${ms.referenceNumber}`,
      createdAt: now
    });
    saveSandboxDb(dbState);
    res.json(dbState.manuscripts[idx]);
  });
  app.get("/api/sandbox/manuscripts/:id/reviews", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    const dbState = loadSandboxDb();
    const ms = dbState.manuscripts.find((m) => m.id === req.params.id);
    if (!ms || !canViewManuscript(actor, ms) || !canAccessPeerReviewWorkspace(actor)) {
      res.status(403).json({ error: "Forbidden." });
      return;
    }
    const visible = filterVisiblePeerReviews(
      actor,
      dbState.reviews.filter((r) => r.manuscriptId === ms.id)
    ).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    res.json(visible);
  });
  app.post("/api/sandbox/manuscripts/:id/reviews", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    const dbState = loadSandboxDb();
    const ms = dbState.manuscripts.find((m) => m.id === req.params.id);
    if (!ms || !canSubmitPeerReview(actor, ms)) {
      res.status(403).json({ error: "Forbidden: Only assigned reviewers or editorial staff can submit peer reviews." });
      return;
    }
    const body = req.body;
    const normalizedScores = {
      originality: clampRubricScore(Number(body.rubricScores?.originality ?? 3)),
      rigor: clampRubricScore(Number(body.rubricScores?.rigor ?? 3)),
      clarity: clampRubricScore(Number(body.rubricScores?.clarity ?? 3)),
      citations: clampRubricScore(Number(body.rubricScores?.citations ?? 3))
    };
    const annotations = Array.isArray(body.annotations) ? body.annotations.slice(0, 30).map((ann, idx) => ({
      id: String(ann.id || `ann_${idx + 1}`).slice(0, 128),
      section: ann.section,
      locationRef: String(ann.locationRef || "").trim().slice(0, 120),
      severity: ann.severity,
      comment: String(ann.comment || "").trim().slice(0, 1500)
    })) : [];
    const status = body.status === "submitted" ? "submitted" : "draft";
    const summaryFeedback = String(body.summaryFeedback || "").trim().slice(0, 5e3);
    const confidentialEditorNote = String(body.confidentialEditorNote || "").trim().slice(0, 2e3);
    const validation = validatePeerReviewInput({
      rubricScores: normalizedScores,
      summaryFeedback,
      annotations,
      status
    });
    if (!validation.valid) {
      res.status(400).json({ error: validation.error || "Invalid peer review submission." });
      return;
    }
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const targetId = typeof body.id === "string" && body.id.trim() || `rev_${actor.uid}_${ms.id}`;
    const existingIdx = dbState.reviews.findIndex(
      (r) => r.manuscriptId === ms.id && (r.id === targetId || r.reviewerId === actor.uid)
    );
    const overallScore = calculateOverallScore(normalizedScores);
    const saved = {
      id: existingIdx >= 0 ? dbState.reviews[existingIdx].id : targetId,
      manuscriptId: ms.id,
      manuscriptAuthorId: ms.authorId,
      reviewerId: actor.uid,
      reviewerName: actor.displayName,
      reviewerAffiliation: actor.affiliation || "",
      recommendation: body.recommendation || "minor_revision",
      rubricScores: normalizedScores,
      overallScore,
      summaryFeedback,
      confidentialEditorNote,
      annotations,
      status,
      createdAt: existingIdx >= 0 ? dbState.reviews[existingIdx].createdAt : now,
      updatedAt: now
    };
    if (existingIdx >= 0) dbState.reviews[existingIdx] = saved;
    else dbState.reviews.unshift(saved);
    if (status === "submitted") {
      dbState.history.unshift({
        id: createId("hist"),
        manuscriptId: ms.id,
        manuscriptAuthorId: ms.authorId,
        actorId: actor.uid,
        actorName: actor.displayName,
        action: "Submitted peer review",
        details: `Rubric score ${overallScore.toFixed(1)}/5 (${saved.recommendation.replace(/_/g, " ")}) with ${annotations.length} section annotation${annotations.length === 1 ? "" : "s"}.`,
        createdAt: now
      });
      if (ms.assignedEditorId && ms.assignedEditorId !== actor.uid) {
        dbState.notifications.unshift({
          id: createId("ntf"),
          userId: ms.assignedEditorId,
          title: `Peer review submitted: ${ms.referenceNumber}`,
          message: `${actor.displayName} submitted a peer review (${overallScore.toFixed(1)}/5) on "${ms.title}".`,
          link: `/editorial/manuscripts/${ms.id}`,
          read: false,
          createdAt: now
        });
      }
    }
    saveSandboxDb(dbState);
    res.json(saved);
  });
  app.get("/api/sandbox/quotations", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    const dbState = loadSandboxDb();
    const list = canAccessEditorialWorkspace(actor) || canAccessAdminConsole(actor) ? dbState.quotations : dbState.quotations.filter((q) => q.authorId === actor.uid);
    res.json(list);
  });
  app.post("/api/sandbox/quotations", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    const dbState = loadSandboxDb();
    const { manuscriptId, manuscriptTitle, serviceIds, notes, estimatedAmount, currency } = req.body;
    const ms = dbState.manuscripts.find((m) => m.id === manuscriptId);
    if (!ms || ms.authorId !== actor.uid) {
      res.status(403).json({ error: "You can only request quotations for your own manuscripts." });
      return;
    }
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const created = {
      id: createId("qt"),
      manuscriptId,
      manuscriptTitle: manuscriptTitle || ms.title,
      authorId: actor.uid,
      serviceIds,
      notes,
      status: "requested",
      estimatedAmount,
      currency: currency || "USD",
      createdAt: now,
      updatedAt: now
    };
    dbState.quotations.unshift(created);
    dbState.auditLogs.unshift({
      id: createId("log"),
      actorId: actor.uid,
      actorName: actor.displayName,
      action: "request_quotation",
      targetType: "quotations",
      targetId: created.id,
      summary: `Requested service quotation for ${ms.referenceNumber}`,
      createdAt: now
    });
    saveSandboxDb(dbState);
    res.json(created);
  });
  app.patch("/api/sandbox/quotations/:id", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    const dbState = loadSandboxDb();
    const idx = dbState.quotations.findIndex((q) => q.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: "Quotation not found." });
      return;
    }
    const qt = dbState.quotations[idx];
    if (!canAccessAdminConsole(actor) && !canAccessEditorialWorkspace(actor) && qt.authorId !== actor.uid) {
      res.status(403).json({ error: "Forbidden." });
      return;
    }
    const now = (/* @__PURE__ */ new Date()).toISOString();
    dbState.quotations[idx] = {
      ...qt,
      ...req.body,
      updatedAt: now
    };
    saveSandboxDb(dbState);
    res.json(dbState.quotations[idx]);
  });
  app.get("/api/sandbox/notifications", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    res.json(loadSandboxDb().notifications.filter((n) => n.userId === actor.uid));
  });
  app.patch("/api/sandbox/notifications/:id/read", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    const dbState = loadSandboxDb();
    const idx = dbState.notifications.findIndex((n) => n.id === req.params.id && n.userId === actor.uid);
    if (idx >= 0) {
      dbState.notifications[idx].read = true;
      saveSandboxDb(dbState);
    }
    res.json({ ok: true });
  });
  app.get("/api/sandbox/audit-logs", (req, res) => {
    const actor = requireSandboxActor(req, res);
    if (!actor) return;
    if (!canAccessAdminConsole(actor)) {
      res.status(403).json({ error: "Forbidden: Admin permissions required." });
      return;
    }
    res.json(loadSandboxDb().auditLogs);
  });
  app.post("/api/contact", (req, res) => {
    const { name, email, subject, message } = req.body;
    if (!name?.trim() || !email?.trim() || !message?.trim()) {
      res.status(400).json({ error: "Name, email, and message are required." });
      return;
    }
    const existing = fs.existsSync(CONTACT_LOG_PATH) ? JSON.parse(fs.readFileSync(CONTACT_LOG_PATH, "utf-8")) : [];
    existing.unshift({
      id: createId("inq"),
      name: name.trim(),
      email: email.trim(),
      subject: (subject || "General Inquiry").trim(),
      message: message.trim(),
      receivedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    fs.writeFileSync(CONTACT_LOG_PATH, JSON.stringify(existing, null, 2), "utf-8");
    res.json({ ok: true, message: "Inquiry recorded. Editorial support will respond to your email." });
  });
  app.post("/api/ai/assist", async (req, res) => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey === "MY_GEMINI_API_KEY") {
      res.status(503).json({
        error: "Optional Gemini drafting assistance is not configured (GEMINI_API_KEY missing). Core workflows operate normally without AI."
      });
      return;
    }
    const { task, content } = req.body;
    if (!content?.trim()) {
      res.status(400).json({ error: "Input text is required for drafting assistance." });
      return;
    }
    try {
      const { GoogleGenAI } = await import("@google/genai");
      const ai = new GoogleGenAI({ apiKey });
      const response = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: `You are an editorial assistant helping an author refine metadata. Task: ${task || "suggest keywords and polish abstract"}. Provide concise, clearly advisory suggestions without fabricating citations, DOIs, or peer-review decisions.

Text:
${content.slice(0, 4e3)}`
      });
      res.json({
        advisory: true,
        disclaimer: "AI-generated drafting suggestion for author/editor review only.",
        suggestion: response.text || ""
      });
    } catch {
      res.status(500).json({ error: "AI assistance request could not be completed." });
    }
  });
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Griots Books server running on http://0.0.0.0:${PORT}`);
  });
}
var ASSET_FALLBACK_COVER = "/src/assets/images/cover_sample_monograph_1795006816253.jpg";
startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
