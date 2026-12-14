import { z } from "zod"

// z.string().url() accepts any scheme (javascript:, data:, ftp:). Every URL
// that reaches storage must be http(s) so a stored value cannot become a
// script payload if it is ever rendered into an attribute or redirect.
const httpUrlSchema = z
  .string()
  .max(2000)
  .url()
  .refine(
    (value) => {
      try {
        const parsed = new URL(value)
        return parsed.protocol === "http:" || parsed.protocol === "https:"
      } catch {
        return false
      }
    },
    { message: "URL must use http or https" }
  )

const attachmentSchema = z.object({
  url: httpUrlSchema,
  name: z.string().max(200).trim(),
  type: z.string().max(100).trim(),
})

// User validation schemas
export const loginSchema = z.object({
  username: z.string().min(3).max(50).trim(),
  // Bounded so a multi-megabyte credential string cannot be used to burn CPU in
  // bcrypt or JSON parsing. bcrypt itself only reads the first 72 bytes.
  password: z.string().min(1).max(200),
})

export const passwordStrengthSchema = z.string()
  .min(12, "Password must be at least 12 characters long")
  .regex(/[a-z]/, "Password must contain at least one lowercase letter")
  .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
  .regex(/\d/, "Password must contain at least one number")
  .regex(/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/, "Password must contain at least one special character")

export const createUserSchema = z.object({
  name: z.string().min(2).max(100).trim(),
  username: z.string().min(3).max(50).regex(/^[a-zA-Z0-9_]+$/, "Username can only contain letters, numbers, and underscores"),
  password: passwordStrengthSchema,
  role: z.enum(["user", "volunteer", "admin"]),
})

export const updateUserSchema = z.object({
  name: z.string().min(2).max(100).trim().optional(),
  role: z.enum(["user", "volunteer", "admin"]).optional(),
})

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: passwordStrengthSchema,
})

// Item validation schemas
export const createItemSchema = z.object({
  imageUrl: z
    .string()
    .max(5000)
    .refine(
      (url) => {
        // Must be an http(s) URL without path traversal. Base64 data URLs are
        // rejected: images are uploaded to Blob storage and referenced by URL.
        return (
          /^https?:\/\//i.test(url) &&
          !url.includes("..") &&
          !url.startsWith("file://") &&
          !/^\/|^[A-Za-z]:\\/.test(url)
        )
      },
      { message: "Invalid image URL format" }
    ),
  category: z.string().min(1).max(100).trim().refine((val) => !val.includes(".."), {
    message: "Category contains invalid characters",
  }),
  color: z.string().max(50).trim().refine((val) => !val || !val.includes(".."), {
    message: "Color contains invalid characters",
  }).optional(),
  location: z.string().min(1).max(200).trim().refine((val) => !val.includes(".."), {
    message: "Location contains invalid characters",
  }),
  dateFounded: z.string().datetime(),
  description: z.string().max(1000).trim().refine((val) => !val || !val.includes(".."), {
    message: "Description contains invalid characters",
  }).optional(),
  uniqueMarkings: z.string().max(500).trim().refine((val) => !val || !val.includes(".."), {
  message: "Unique markings contains invalid characters",
  }).optional(),
})

export const updateItemSchema = z.object({
  status: z.enum(["available", "claimed", "released", "donated"]).optional(),
  description: z.string().max(1000).trim().optional(),
})

// Claim validation schemas
export const createClaimSchema = z.object({
  itemId: z
    .string()
    .min(1)
    .refine((val) => /^c[a-z0-9]{24}$/i.test(val) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val), {
      message: "Invalid item ID format",
    }),
  proofImage: z
    .string()
    .max(5000)
    .refine(
      (url) => {
        // Must be an http(s) URL without path traversal. Base64 data URLs are
        // rejected: proof photos are uploaded to Blob storage and referenced by URL.
        return (
          /^https?:\/\//i.test(url) &&
          !url.includes("..") &&
          !url.startsWith("file://") &&
          !/^\/|^[A-Za-z]:\\/.test(url)
        )
      },
      { message: "Invalid proof image URL format" }
    ),
  notes: z.string().max(500).trim().refine((val) => !val || !val.includes(".."), {
  message: "Notes contains invalid characters",
  }).optional(),
})

export const updateClaimSchema = z.object({
  status: z.enum(["pending", "approved", "released", "rejected"]).optional(),
  releaseNotes: z.string().max(500).trim().optional(),
})

// Order validation schemas
export const createOrderSchema = z.object({
  title: z.string().min(1).max(200).trim(),
  message: z.string().min(1).max(2000).trim(),
  priority: z.enum(["low", "medium", "high"]).default("medium"),
  userId: z.string().min(1),
})

export const updateOrderSchema = z.object({
  status: z.enum(["read"]),
})

// Mission validation schemas
const missionPriority = z.enum(["low", "medium", "high", "critical"])
const missionStatus = z.enum(["pending", "in_progress", "completed", "cancelled"])

export const createMissionSchema = z.object({
  title: z.string().min(1).max(200).trim(),
  description: z.string().max(1000).trim().default(""),
  instructions: z.string().max(5000).trim().default(""),
  priority: missionPriority.default("medium"),
  status: missionStatus.default("pending"),
  dueDate: z.string().max(20).trim().optional().nullable(),
  location: z.string().max(200).trim().optional().nullable(),
  assignedTo: z.string().min(1),
})

export const updateMissionSchema = z.object({
  title: z.string().min(1).max(200).trim().optional(),
  description: z.string().max(1000).trim().optional(),
  instructions: z.string().max(5000).trim().optional(),
  priority: missionPriority.optional(),
  status: missionStatus.optional(),
  dueDate: z.string().max(20).trim().optional().nullable(),
  location: z.string().max(200).trim().optional().nullable(),
  completionNotes: z.string().max(1000).trim().optional(),
  assignedTo: z.string().min(1).optional(),
})

// Meeting minutes validation schemas
const actionItemSchema = z.object({
  item: z.string().min(1).max(500).trim(),
  assignedTo: z.string().min(1).max(200).trim(),
  dueDate: z.string().max(20).trim().optional().nullable(),
  status: z.enum(["pending", "in_progress", "completed"]).default("pending"),
})

const stringArraySchema = z.array(z.string().min(1).max(500).trim()).max(200)

export const createMeetingMinutesSchema = z.object({
  title: z.string().min(1).max(200).trim(),
  meetingDate: z.string().min(1).max(20).trim(),
  location: z.string().max(200).trim().optional().nullable(),
  attendees: stringArraySchema.default([]),
  agenda: stringArraySchema.default([]),
  discussion: z.string().max(10000).trim().default(""),
  actionItems: z.array(actionItemSchema).max(200).default([]),
  decisions: stringArraySchema.default([]),
  nextMeetingDate: z.string().max(20).trim().optional().nullable(),
})

export const updateMeetingMinutesSchema = z.object({
  title: z.string().min(1).max(200).trim().optional(),
  meetingDate: z.string().min(1).max(20).trim().optional(),
  location: z.string().max(200).trim().optional().nullable(),
  attendees: stringArraySchema.optional(),
  agenda: stringArraySchema.optional(),
  discussion: z.string().max(10000).trim().optional(),
  actionItems: z.array(actionItemSchema).max(200).optional(),
  decisions: stringArraySchema.optional(),
  nextMeetingDate: z.string().max(20).trim().optional().nullable(),
})

// Location validation schemas
export const createLocationSchema = z.object({
  name: z.string().min(1).max(200).trim(),
  description: z.string().max(500).trim().optional(),
  category: z.string().max(100).trim().optional(),
  userId: z.string().min(1).optional(),
})

export const updateLocationSchema = z.object({
  name: z.string().min(1).max(200).trim().optional(),
  description: z.string().max(500).trim().optional().nullable(),
  category: z.string().max(100).trim().optional().nullable(),
  userId: z.string().min(1).optional(),
})

// Playbook validation schemas
export const createPlaybookSchema = z.object({
  title: z.string().min(1).max(200).trim(),
  scenario: z.string().min(1).max(1000).trim(),
  protocol: z.string().min(1).max(2000).trim(),
  priority: z.enum(["low", "medium", "high", "critical"]).optional(),
  userId: z.string().min(1).optional(),
})

export const updatePlaybookSchema = z.object({
  title: z.string().min(1).max(200).trim().optional(),
  scenario: z.string().min(1).max(1000).trim().optional(),
  protocol: z.string().min(1).max(2000).trim().optional(),
  priority: z.enum(["low", "medium", "high", "critical"]).optional(),
  userId: z.string().min(1).optional(),
})

// Service record validation schemas
export const createServiceRecordSchema = z.object({
  userId: z.string().min(1),
  serviceDate: z.string().datetime(),
  attended: z.boolean().optional(),
  served: z.boolean().optional(),
  notes: z.string().max(500).trim().optional(),
})

// Occurrence category validation schemas
export const createOccurrenceCategorySchema = z.object({
  name: z.string().min(1).max(100).trim(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#6366f1"),
})

export const updateOccurrenceCategorySchema = z.object({
  name: z.string().min(1).max(100).trim().optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  isActive: z.boolean().optional(),
})

// Occurrence book validation schemas
export const createOccurrenceBookSchema = z.object({
  title: z.string().min(1).max(200).trim(),
  categoryId: z.string().min(1),
  description: z.string().min(1).max(5000).trim(),
  location: z.string().max(200).trim().optional().nullable(),
  severity: z.enum(["low", "medium", "high", "critical"]).default("medium"),
  status: z.enum(["open", "investigating", "resolved", "closed"]).default("open"),
  occurrenceDate: z.string().min(1).max(20).trim(),
  occurrenceTime: z.string().max(5).trim().optional().nullable(),
  attachments: z.array(attachmentSchema).max(10).default([]),
  linkedItemId: z.string().optional().nullable(),
  linkedClaimId: z.string().optional().nullable(),
  notes: z.string().max(5000).trim().optional().nullable(),
  followUpRequired: z.boolean().default(false),
  followUpNotes: z.string().max(5000).trim().optional().nullable(),
})

export const updateOccurrenceBookSchema = z.object({
  title: z.string().min(1).max(200).trim().optional(),
  categoryId: z.string().min(1).optional(),
  description: z.string().min(1).max(5000).trim().optional(),
  location: z.string().max(200).trim().optional().nullable(),
  severity: z.enum(["low", "medium", "high", "critical"]).optional(),
  status: z.enum(["open", "investigating", "resolved", "closed"]).optional(),
  occurrenceDate: z.string().min(1).max(20).trim().optional(),
  occurrenceTime: z.string().max(5).trim().optional().nullable(),
  attachments: z.array(attachmentSchema).max(10).optional(),
  linkedItemId: z.string().optional().nullable(),
  linkedClaimId: z.string().optional().nullable(),
  notes: z.string().max(5000).trim().optional().nullable(),
  followUpRequired: z.boolean().optional(),
  followUpNotes: z.string().max(5000).trim().optional().nullable(),
})

// Sanitization helper
export function sanitizeString(input: string): string {
  return input
    .trim()
    // Strip NUL and other control characters that can break logs/headers.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/[<>]/g, "") // Remove potential HTML tag delimiters
    .replace(/(^|\s)on\w+\s*=/gi, "$1") // Drop event-handler attributes
    .replace(/javascript\s*:/gi, "") // Neutralize the js: scheme
}

// Credentials must reach the hash byte-for-byte; sanitizing them would silently
// change users' passwords.
const UNSANITIZED_KEYS = new Set(["password", "currentPassword", "newPassword"])

function sanitizeDeep(value: unknown, key?: string): unknown {
  if (typeof value === "string") {
    return key && UNSANITIZED_KEYS.has(key) ? value : sanitizeString(value)
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeDeep(entry))
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([entryKey, entryValue]) => [
        entryKey,
        sanitizeDeep(entryValue, entryKey),
      ])
    )
  }
  return value
}

// Validate and sanitize input
export function validateAndSanitize<T>(schema: z.ZodSchema<T>, data: unknown): { success: true; data: T } | { success: false; error: string } {
  try {
    // Validate first, then sanitize every string in the parsed result. This
    // keeps the Zod refinements (lengths, enums, URL schemes) operating on the
    // raw input while guaranteeing that nothing text-like reaches Prisma
    // unsanitized.
    const result = sanitizeDeep(schema.parse(data)) as T
    return { success: true, data: result }
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { success: false, error: error.issues.map(e => `${e.path.join(".")}: ${e.message}`).join(", ") }
    }
    return { success: false, error: "Validation failed" }
  }
}