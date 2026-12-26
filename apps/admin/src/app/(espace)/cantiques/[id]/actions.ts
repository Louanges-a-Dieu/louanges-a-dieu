'use server';

import { StorageKey } from '@lad/shared-contracts';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import {
  AUDIO_CONTENT_TYPES,
  MAX_AUDIO_BYTES,
  audioExtension,
  audioUrl,
  parseDuration,
  parseSegments,
  uploadKey,
} from '@/lib/audio';
import { requireEditor } from '@/lib/auth';
import {
  b2Config,
  b2ErrorMessage,
  checkAudioFile,
  fileExists,
  uploadTarget,
} from '@/lib/backblaze';
import { back, errorMessage } from '@/lib/redirect';
import { normalizeSectionText, themeSlug } from '@/lib/text';
import { checkYoutubeVideo, youtubeId } from '@/lib/video';
import {
  OptionalInt,
  OptionalText,
  PublicationStatus,
  RelationType,
  RequiredText,
  RightsStatus,
  SectionType,
  Uuid,
} from '@/lib/validation';

const page = (id: string) => `/cantiques/${id}`;

function done(id: string, ok: string): never {
  revalidatePath(page(id));
  back(page(id), { ok });
}

async function run(
  id: string,
  ok: string,
  call: () => PromiseLike<{ error: { message?: string } | null }>,
) {
  const { error } = await call();
  if (error) back(page(id), { erreur: errorMessage(error, 'Modification refusée.') });
  done(id, ok);
}

// ------------------------------------------------------------- métadonnées

const Metadata = z.object({
  id: Uuid,
  title: RequiredText,
  opening_line: OptionalText,
  editorial_notes: OptionalText,
});

export async function updateMetadataAction(form: FormData) {
  const parsed = Metadata.safeParse(Object.fromEntries(form));
  const id = String(form.get('id'));
  if (!parsed.success) back(page(id), { erreur: 'Le titre est obligatoire.' });
  const { supabase } = await requireEditor();
  const { id: hymnId, ...values } = parsed.data;
  await run(hymnId, 'Informations enregistrées.', () =>
    supabase.from('hymns').update(values).eq('id', hymnId),
  );
}

// ---------------------------------------------------------------- sections

const Section = z.object({
  hymn_id: Uuid,
  section_id: Uuid.optional().or(z.literal('').transform(() => undefined)),
  section_type: SectionType,
  section_number: OptionalInt,
  text: RequiredText,
});

export async function saveSectionAction(form: FormData) {
  const hymnId = String(form.get('hymn_id'));
  const parsed = Section.safeParse(Object.fromEntries(form));
  if (!parsed.success)
    back(page(hymnId), { erreur: 'Section invalide : le texte est obligatoire.' });
  const { supabase } = await requireEditor();
  const { section_id, hymn_id, ...rest } = parsed.data;
  const values = { ...rest, text: normalizeSectionText(rest.text) };
  if (section_id) {
    await run(hymn_id, 'Section enregistrée.', () =>
      supabase.from('hymn_sections').update(values).eq('id', section_id).eq('hymn_id', hymn_id),
    );
  }
  const { data: last } = await supabase
    .from('hymn_sections')
    .select('display_order')
    .eq('hymn_id', hymn_id)
    .order('display_order', { ascending: false })
    .limit(1);
  const display_order = (last?.[0]?.display_order ?? -1) + 1;
  await run(hymn_id, 'Section ajoutée.', () =>
    supabase.from('hymn_sections').insert({ ...values, hymn_id, display_order }),
  );
}

const SectionRef = z.object({ hymn_id: Uuid, section_id: Uuid });

export async function deleteSectionAction(form: FormData) {
  const parsed = SectionRef.parse(Object.fromEntries(form));
  const { supabase } = await requireEditor();
  await run(parsed.hymn_id, 'Section supprimée.', () =>
    supabase
      .from('hymn_sections')
      .delete()
      .eq('id', parsed.section_id)
      .eq('hymn_id', parsed.hymn_id),
  );
}

const Move = SectionRef.extend({ direction: z.enum(['up', 'down']) });

/** Échange la position avec la section voisine. */
export async function moveSectionAction(form: FormData) {
  const parsed = Move.parse(Object.fromEntries(form));
  const { supabase } = await requireEditor();
  const { data: sections } = await supabase
    .from('hymn_sections')
    .select('id, display_order')
    .eq('hymn_id', parsed.hymn_id)
    .order('display_order');
  const list = sections ?? [];
  const i = list.findIndex((s) => s.id === parsed.section_id);
  const j = parsed.direction === 'up' ? i - 1 : i + 1;
  if (i < 0 || j < 0 || j >= list.length) done(parsed.hymn_id, 'Ordre inchangé.');
  const [a, b] = [list[i]!, list[j]!];
  for (const [id, order] of [
    [a.id, b.display_order],
    [b.id, a.display_order],
  ] as const) {
    const { error } = await supabase
      .from('hymn_sections')
      .update({ display_order: order })
      .eq('id', id);
    if (error) back(page(parsed.hymn_id), { erreur: errorMessage(error, 'Déplacement refusé.') });
  }
  done(parsed.hymn_id, 'Ordre des sections modifié.');
}

// -------------------------------------------------------------- références

const Reference = z.object({
  hymn_id: Uuid,
  book: RequiredText,
  chapter_start: z.coerce.number().int().positive(),
  verse_start: OptionalInt,
  chapter_end: OptionalInt,
  verse_end: OptionalInt,
  display_text: OptionalText,
});

export async function addReferenceAction(form: FormData) {
  const hymnId = String(form.get('hymn_id'));
  const parsed = Reference.safeParse(Object.fromEntries(form));
  if (!parsed.success)
    back(page(hymnId), { erreur: 'Référence invalide : livre et chapitre obligatoires.' });
  const { supabase } = await requireEditor();
  await run(parsed.data.hymn_id, 'Référence ajoutée.', () =>
    supabase.from('bible_references').insert(parsed.data),
  );
}

export async function deleteReferenceAction(form: FormData) {
  const parsed = z.object({ hymn_id: Uuid, reference_id: Uuid }).parse(Object.fromEntries(form));
  const { supabase } = await requireEditor();
  await run(parsed.hymn_id, 'Référence supprimée.', () =>
    supabase
      .from('bible_references')
      .delete()
      .eq('id', parsed.reference_id)
      .eq('hymn_id', parsed.hymn_id),
  );
}

// --------------------------------------------------------------- relations

const Relation = z.object({
  hymn_id: Uuid,
  relation: RelationType,
  related_label: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[1-9]\d{0,3}(bis|ter)?$/),
  notes: OptionalText,
});

export async function addRelationAction(form: FormData) {
  const hymnId = String(form.get('hymn_id'));
  const parsed = Relation.safeParse({
    ...Object.fromEntries(form),
    related_label: String(form.get('related_label') ?? '').replace(/\s+/g, ''),
  });
  if (!parsed.success)
    back(page(hymnId), { erreur: 'Numéro du cantique lié invalide (ex. 37 ou 37bis).' });
  const { supabase } = await requireEditor();
  const { data: hymn } = await supabase
    .from('hymns')
    .select('edition_id')
    .eq('id', hymnId)
    .single();
  const { data: related } = await supabase
    .from('hymns')
    .select('id')
    .eq('edition_id', hymn?.edition_id ?? '')
    .eq('number_label', parsed.data.related_label)
    .maybeSingle();
  if (!related)
    back(page(hymnId), { erreur: `Le cantique ${parsed.data.related_label} n’existe pas.` });
  if (related.id === hymnId)
    back(page(hymnId), { erreur: 'Un cantique ne peut pas être lié à lui-même.' });
  await run(hymnId, 'Relation ajoutée.', () =>
    supabase.from('hymn_relations').insert({
      hymn_id: hymnId,
      related_hymn_id: related.id,
      relation: parsed.data.relation,
      notes: parsed.data.notes,
    }),
  );
}

export async function deleteRelationAction(form: FormData) {
  const parsed = z
    .object({ hymn_id: Uuid, related_hymn_id: Uuid, relation: RelationType })
    .parse(Object.fromEntries(form));
  const { supabase } = await requireEditor();
  await run(parsed.hymn_id, 'Relation supprimée.', () =>
    supabase
      .from('hymn_relations')
      .delete()
      .eq('hymn_id', parsed.hymn_id)
      .eq('related_hymn_id', parsed.related_hymn_id)
      .eq('relation', parsed.relation),
  );
}

// ------------------------------------------------------------------ droits

const Rights = z.object({
  hymn_id: Uuid,
  rights_status: RightsStatus,
  rights_holder: OptionalText,
  license_type: OptionalText,
  valid_until: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .catch(null),
  notes: OptionalText,
});

/** Registre des droits (9.11) : nouvel enregistrement, le plus récent fait foi. */
export async function addRightsAction(form: FormData) {
  const hymnId = String(form.get('hymn_id'));
  const parsed = Rights.safeParse(Object.fromEntries(form));
  if (!parsed.success) back(page(hymnId), { erreur: 'Enregistrement de droits invalide.' });
  const { supabase } = await requireEditor();
  await run(hymnId, 'Droits enregistrés.', () =>
    supabase.from('rights_records').insert(parsed.data),
  );
}

// ------------------------------------------------------------------ statut

export async function setStatusAction(form: FormData) {
  const parsed = z.object({ id: Uuid, status: PublicationStatus }).parse(Object.fromEntries(form));
  const { supabase } = await requireEditor();
  const { data, error } = await supabase.rpc('set_hymns_status', {
    p_hymn_ids: [parsed.id],
    p_status: parsed.status,
  });
  const result = (data as { ok: boolean; error: string | null }[] | null)?.[0];
  if (error || !result?.ok) {
    back(page(parsed.id), {
      erreur: result?.error ?? errorMessage(error, 'Changement de statut refusé.'),
    });
  }
  revalidatePath('/', 'layout');
  done(parsed.id, 'Statut modifié.');
}

// -------------------------------------------------------- auteurs, thèmes

const PersonRole = z.enum(['author', 'composer', 'translator', 'arranger']);

/** Auteur, compositeur… : personne existante (même nom) réutilisée, sinon créée. */
export async function addPersonAction(form: FormData) {
  const hymnId = String(form.get('hymn_id'));
  const parsed = z
    .object({ hymn_id: Uuid, full_name: RequiredText, role: PersonRole })
    .safeParse(Object.fromEntries(form));
  if (!parsed.success) back(page(hymnId), { erreur: 'Nom et rôle obligatoires.' });
  const { supabase } = await requireEditor();
  const { data: existing } = await supabase
    .from('people')
    .select('id')
    .ilike('full_name', parsed.data.full_name.replace(/[%_\\]/g, '\\$&'))
    .limit(1);
  let personId = existing?.[0]?.id as string | undefined;
  if (!personId) {
    const { data, error } = await supabase
      .from('people')
      .insert({ full_name: parsed.data.full_name })
      .select('id')
      .single();
    if (error)
      back(page(hymnId), { erreur: errorMessage(error, 'Création de la personne refusée.') });
    personId = data.id;
  }
  await run(hymnId, 'Personne ajoutée.', () =>
    supabase
      .from('hymn_people')
      .insert({ hymn_id: hymnId, person_id: personId, role: parsed.data.role }),
  );
}

export async function deletePersonAction(form: FormData) {
  const parsed = z
    .object({ hymn_id: Uuid, person_id: Uuid, role: PersonRole })
    .parse(Object.fromEntries(form));
  const { supabase } = await requireEditor();
  await run(parsed.hymn_id, 'Personne retirée.', () =>
    supabase
      .from('hymn_people')
      .delete()
      .eq('hymn_id', parsed.hymn_id)
      .eq('person_id', parsed.person_id)
      .eq('role', parsed.role),
  );
}

/** Thème existant (même nom) réutilisé, sinon créé. */
export async function addThemeAction(form: FormData) {
  const hymnId = String(form.get('hymn_id'));
  const parsed = z
    .object({ hymn_id: Uuid, name: RequiredText })
    .safeParse(Object.fromEntries(form));
  if (!parsed.success) back(page(hymnId), { erreur: 'Nom du thème obligatoire.' });
  const slug = themeSlug(parsed.data.name);
  if (!slug) back(page(hymnId), { erreur: 'Nom du thème invalide.' });
  const { supabase } = await requireEditor();
  const { data: existing } = await supabase.from('themes').select('id').eq('slug', slug).limit(1);
  let themeId = existing?.[0]?.id as string | undefined;
  if (!themeId) {
    const { data, error } = await supabase
      .from('themes')
      .insert({ name: parsed.data.name, slug })
      .select('id')
      .single();
    if (error) back(page(hymnId), { erreur: errorMessage(error, 'Création du thème refusée.') });
    themeId = data.id;
  }
  await run(hymnId, 'Thème ajouté.', () =>
    supabase
      .from('hymn_themes')
      .insert({ hymn_id: hymnId, theme_id: themeId, source: 'editorial' }),
  );
}

export async function deleteThemeAction(form: FormData) {
  const parsed = z.object({ hymn_id: Uuid, theme_id: Uuid }).parse(Object.fromEntries(form));
  const { supabase } = await requireEditor();
  await run(parsed.hymn_id, 'Thème retiré.', () =>
    supabase
      .from('hymn_themes')
      .delete()
      .eq('hymn_id', parsed.hymn_id)
      .eq('theme_id', parsed.theme_id),
  );
}

// ------------------------------------------------- enregistrements audio

const MediaType = z.enum([
  'melody',
  'accompaniment',
  'choir',
  'soprano',
  'alto',
  'tenor',
  'bass',
  'instrumental',
  'other',
]);

const AudioTrackForm = z.object({
  hymn_id: Uuid,
  media_type: MediaType,
  storage_key: z.string().transform((v) => v.trim().replace(/^\/+/, '')),
  duration: z.string().catch(''),
  rights_status: RightsStatus,
});

/** Rattache un fichier déjà déposé sur Backblaze B2 (ADR-016) au cantique. */
export async function addAudioTrackAction(form: FormData) {
  const hymnId = String(form.get('hymn_id'));
  const parsed = AudioTrackForm.safeParse(Object.fromEntries(form));
  if (!parsed.success) back(page(hymnId), { erreur: 'Enregistrement invalide.' });
  const { storage_key, duration, ...rest } = parsed.data;
  if (!StorageKey.safeParse(storage_key).success) {
    back(page(hymnId), {
      erreur:
        'Chemin du fichier invalide : chemin dans le compartiment (pas une adresse web), ' +
        'lettres sans accent, chiffres, « . _ - / », et fichier .mp3, .m4a ou .aac.',
    });
  }
  const seconds = parseDuration(duration);
  if (seconds === 'invalide') {
    back(page(hymnId), { erreur: 'Durée invalide : « 3:05 », ou laisser vide.' });
  }
  const { supabase } = await requireEditor();
  // Chemin vérifié quand l'adresse publique est connue (erreur de frappe, majuscules).
  const url = audioUrl(storage_key);
  const check = url ? await checkAudioFile(url) : 'unknown';
  if (check === 'missing') {
    back(page(hymnId), {
      erreur: `Fichier introuvable sur Backblaze : « ${storage_key} » (vérifier le chemin, majuscules comprises).`,
    });
  }
  // Le navigateur envoie le fichier directement à Backblaze : son nom et sa
  // taille annoncés ne prouvent rien, le serveur contrôle le fichier reçu.
  if (check === 'too_large') back(page(hymnId), { erreur: 'Fichier trop lourd (100 Mo au plus).' });
  if (check === 'not_audio') {
    back(page(hymnId), {
      erreur: 'Ce fichier n’est pas un enregistrement MP3, M4A ou AAC, malgré son nom.',
    });
  }
  await run(hymnId, 'Enregistrement ajouté.', () =>
    supabase.from('audio_tracks').insert({ ...rest, storage_key, duration_seconds: seconds }),
  );
}

const UploadRequest = z.object({
  hymn_id: Uuid,
  media_type: MediaType,
  file_name: z.string().min(1).max(300),
  size: z.int().positive(),
});

export type UploadTicket =
  | {
      ok: true;
      uploadUrl: string;
      authorizationToken: string;
      storageKey: string;
      contentType: string;
    }
  | { ok: false; error: string };

/**
 * Prépare le dépôt d'un fichier choisi sur la fiche : chemin libre dans le
 * compartiment et adresse d'envoi Backblaze. Le navigateur envoie ensuite le
 * fichier lui-même, puis le rattache avec {@link addAudioTrackAction}.
 */
export async function prepareAudioUploadAction(request: {
  hymn_id: string;
  media_type: string;
  file_name: string;
  size: number;
}): Promise<UploadTicket> {
  const { supabase } = await requireEditor();
  const parsed = UploadRequest.safeParse(request);
  if (!parsed.success) return { ok: false, error: 'Demande d’envoi invalide.' };
  const { hymn_id, media_type, file_name, size } = parsed.data;
  const ext = audioExtension(file_name);
  if (!ext) return { ok: false, error: 'Format refusé : fichier .mp3, .m4a ou .aac uniquement.' };
  if (size > MAX_AUDIO_BYTES) return { ok: false, error: 'Fichier trop lourd (100 Mo au plus).' };
  const config = b2Config();
  if (!config) return { ok: false, error: 'Envoi direct non configuré (clé Backblaze absente).' };

  const { data: hymn } = await supabase
    .from('hymns')
    .select('number_numeric, number_suffix')
    .eq('id', hymn_id)
    .maybeSingle();
  if (!hymn) return { ok: false, error: 'Cantique introuvable.' };
  const first = uploadKey(hymn, media_type, ext);
  const { data: tracks } = await supabase
    .from('audio_tracks')
    .select('storage_key')
    .like('storage_key', `${first.slice(0, first.lastIndexOf('/') + 1)}%`);

  // Jamais d'écrasement : ni un chemin déjà rattaché, ni un fichier déjà présent.
  const taken = new Set((tracks ?? []).map((t) => t.storage_key));
  let storageKey: string | null = null;
  for (let attempt = 1; attempt <= 20 && !storageKey; attempt++) {
    const key = uploadKey(hymn, media_type, ext, attempt);
    if (taken.has(key)) continue;
    const url = audioUrl(key);
    if (url && (await fileExists(url)) === true) continue;
    storageKey = key;
  }
  if (!storageKey) return { ok: false, error: 'Trop de fichiers pour cette version du cantique.' };

  try {
    const target = await uploadTarget(config);
    return { ok: true, ...target, storageKey, contentType: AUDIO_CONTENT_TYPES[ext]! };
  } catch (error) {
    return { ok: false, error: b2ErrorMessage(error) };
  }
}

const AudioTrackUpdate = z.object({
  hymn_id: Uuid,
  track_id: Uuid,
  media_type: MediaType,
  duration: z.string().catch(''),
  rights_status: RightsStatus,
});

export async function updateAudioTrackAction(form: FormData) {
  const hymnId = String(form.get('hymn_id'));
  const parsed = AudioTrackUpdate.safeParse(Object.fromEntries(form));
  if (!parsed.success) back(page(hymnId), { erreur: 'Enregistrement invalide.' });
  const seconds = parseDuration(parsed.data.duration);
  if (seconds === 'invalide') {
    back(page(hymnId), { erreur: 'Durée invalide : « 3:05 », ou laisser vide.' });
  }
  const { supabase } = await requireEditor();
  await run(hymnId, 'Enregistrement modifié.', () =>
    supabase
      .from('audio_tracks')
      .update({
        media_type: parsed.data.media_type,
        rights_status: parsed.data.rights_status,
        duration_seconds: seconds,
      })
      .eq('id', parsed.data.track_id)
      .eq('hymn_id', hymnId),
  );
}

export async function deleteAudioTrackAction(form: FormData) {
  const parsed = z.object({ hymn_id: Uuid, track_id: Uuid }).parse(Object.fromEntries(form));
  const { supabase } = await requireEditor();
  await run(parsed.hymn_id, 'Enregistrement retiré (le fichier reste sur Backblaze).', () =>
    supabase.from('audio_tracks').delete().eq('id', parsed.track_id).eq('hymn_id', parsed.hymn_id),
  );
}

/** Remplace les passages d'une piste (texte « m:ss Libellé », une ligne par passage). */
export async function saveAudioSegmentsAction(form: FormData) {
  const parsed = z
    .object({ hymn_id: Uuid, track_id: Uuid, segments: z.string().catch('') })
    .parse(Object.fromEntries(form));
  const { supabase } = await requireEditor();
  const { data: sections } = await supabase
    .from('hymn_sections')
    .select('id, section_type, section_number')
    .eq('hymn_id', parsed.hymn_id)
    .order('display_order');
  const result = parseSegments(parsed.segments, sections ?? []);
  if ('error' in result) back(page(parsed.hymn_id), { erreur: `Passages : ${result.error}` });
  await run(parsed.hymn_id, 'Passages enregistrés.', () =>
    supabase.rpc('set_audio_segments', {
      p_track_id: parsed.track_id,
      p_segments: result.segments,
    }),
  );
}

const Cues = z
  .array(
    z.object({
      section_id: Uuid,
      line_index: z.int().nonnegative(),
      start_ms: z.int().nonnegative(),
      end_ms: z.int().positive(),
    }),
  )
  .min(1)
  .refine(
    (cues) =>
      cues.every((c, i) => c.end_ms > c.start_ms && (i === 0 || c.start_ms >= cues[i - 1]!.end_ms)),
    {
      message: 'temps non croissants',
    },
  );

/** Karaoké : remplace les passages d'une piste par sa synchronisation vers par vers. */
export async function saveAudioCuesAction(form: FormData) {
  const hymnId = String(form.get('hymn_id'));
  const trackId = z.uuid().safeParse(form.get('track_id'));
  let cues: z.infer<typeof Cues> | null = null;
  try {
    const parsed = Cues.safeParse(JSON.parse(String(form.get('cues'))));
    if (parsed.success) cues = parsed.data;
  } catch {
    cues = null;
  }
  if (!trackId.success || !cues) {
    back(page(hymnId), { erreur: 'Synchronisation invalide : recommencez.' });
  }
  const { supabase } = await requireEditor();
  await run(hymnId, `Karaoké : ${cues.length} vers synchronisés.`, () =>
    supabase.rpc('set_audio_segments', { p_track_id: trackId.data, p_segments: cues }),
  );
}

// ------------------------------------------------------------------ vidéos
const VideoForm = z.object({
  hymn_id: Uuid,
  link: z.string().max(500),
  media_type: MediaType,
  rights_status: RightsStatus,
});

/**
 * Rattache une vidéo YouTube (migration 0026) : l'identifiant est extrait du
 * lien collé, puis YouTube confirme que la vidéo existe et qu'elle peut être
 * lue dans l'application (intégration autorisée) ; son titre est conservé.
 */
export async function addVideoAction(form: FormData) {
  // Accès vérifié avant d'interroger YouTube.
  const { supabase } = await requireEditor();
  const hymnId = String(form.get('hymn_id'));
  const parsed = VideoForm.safeParse(Object.fromEntries(form));
  if (!parsed.success) back(page(hymnId), { erreur: 'Vidéo invalide.' });
  const { link, ...rest } = parsed.data;
  const youtube_id = youtubeId(link);
  if (!youtube_id) {
    back(page(hymnId), {
      erreur:
        'Lien YouTube non reconnu : coller l’adresse de la vidéo (« youtube.com/watch?v=… » ou « youtu.be/… »).',
    });
  }
  const check = await checkYoutubeVideo(youtube_id);
  if (check.status === 'refused') {
    back(page(hymnId), {
      erreur:
        'YouTube refuse la lecture de cette vidéo hors de son site : elle est privée, ou l’intégration ' +
        'n’est pas autorisée. Dans YouTube Studio : visibilité « Non répertoriée » et case « Autoriser ' +
        'l’intégration » cochée.',
    });
  }
  if (check.status === 'not_found') {
    back(page(hymnId), { erreur: 'Vidéo introuvable sur YouTube : vérifier le lien.' });
  }
  await run(
    hymnId,
    check.status === 'ok'
      ? 'Vidéo ajoutée.'
      : 'Vidéo ajoutée, sans vérification : YouTube ne répond pas. Vérifier qu’elle se lit dans l’app.',
    () =>
      supabase
        .from('hymn_videos')
        .insert({ ...rest, youtube_id, title: check.status === 'ok' ? check.title : null }),
  );
}

const VideoUpdate = z.object({
  hymn_id: Uuid,
  video_id: Uuid,
  media_type: MediaType,
  rights_status: RightsStatus,
});

export async function updateVideoAction(form: FormData) {
  const hymnId = String(form.get('hymn_id'));
  const parsed = VideoUpdate.safeParse(Object.fromEntries(form));
  if (!parsed.success) back(page(hymnId), { erreur: 'Vidéo invalide.' });
  const { supabase } = await requireEditor();
  await run(hymnId, 'Vidéo modifiée.', () =>
    supabase
      .from('hymn_videos')
      .update({ media_type: parsed.data.media_type, rights_status: parsed.data.rights_status })
      .eq('id', parsed.data.video_id)
      .eq('hymn_id', hymnId),
  );
}

export async function deleteVideoAction(form: FormData) {
  const parsed = z.object({ hymn_id: Uuid, video_id: Uuid }).parse(Object.fromEntries(form));
  const { supabase } = await requireEditor();
  await run(parsed.hymn_id, 'Vidéo retirée (elle reste sur YouTube).', () =>
    supabase.from('hymn_videos').delete().eq('id', parsed.video_id).eq('hymn_id', parsed.hymn_id),
  );
}
