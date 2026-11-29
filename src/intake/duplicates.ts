import type { ComplaintCategory, PostgresExecutor } from '../db/types.ts';

export interface DuplicateCandidate {
  readonly complaintId: string;
  readonly referenceCode: string;
  readonly title: string;
  readonly status: string;
  readonly category: ComplaintCategory;
  readonly createdAt: string;
  readonly similarityScore: number;
}

function tokenize(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .normalize('NFKC')
    .match(/[\p{L}\p{N}]{3,}/gu);
  return new Set(words ?? []);
}

export function computeTextOverlapScore(a: string, b: string): number {
  const setA = tokenize(a);
  const setB = tokenize(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let shared = 0;
  for (const token of setA) {
    if (setB.has(token)) shared += 1;
  }
  const union = setA.size + setB.size - shared;
  return union > 0 ? shared / union : 0;
}

/**
 * Detects potential duplicate open complaints on the same unit within the last 30 days.
 * Returns explicit linking candidates so callers link via duplicate_of_complaint_id
 * rather than silently merging complaints.
 */
export async function detectDuplicateComplaints(
  executor: PostgresExecutor,
  actorUserId: string,
  params: {
    readonly organizationId: string;
    readonly unitId: string;
    readonly category: ComplaintCategory;
    readonly title: string;
    readonly description: string;
  }
): Promise<readonly DuplicateCandidate[]> {
  const openRows = await executor.asActor(actorUserId, async (tx) => {
    const res = await tx.query<{
      id: string;
      reference_code: string;
      title: string;
      description: string;
      status: string;
      category: ComplaintCategory;
      created_at: string;
    }>(
      `SELECT id, reference_code, title, description, status, category, created_at::text AS created_at
       FROM public.complaints
       WHERE organization_id = $1
         AND unit_id = $2
         AND status NOT IN ('closed', 'cancelled')
         AND created_at >= now() - interval '30 days'
       ORDER BY created_at DESC
       LIMIT 25`,
      [params.organizationId, params.unitId]
    );
    return res.rows;
  });

  const incomingText = `${params.title} ${params.description}`;
  const candidates: DuplicateCandidate[] = [];

  for (const row of openRows) {
    const textScore = computeTextOverlapScore(incomingText, `${row.title} ${row.description}`);
    const sameCategoryBonus = row.category === params.category ? 0.35 : 0;
    const score = Math.min(1, Number((textScore + sameCategoryBonus).toFixed(2)));
    if (score >= 0.45) {
      candidates.push({
        complaintId: row.id,
        referenceCode: row.reference_code,
        title: row.title,
        status: row.status,
        category: row.category,
        createdAt: row.created_at,
        similarityScore: score
      });
    }
  }

  return candidates.sort((x, y) => y.similarityScore - x.similarityScore);
}
