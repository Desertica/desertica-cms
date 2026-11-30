import fs from 'fs';
import path from 'path';
import type { Core } from '@strapi/strapi';
import { ensureSampleTour } from './sample-tour';
import { registerAutoTranslate, registerTranslateRoute } from './translate';
import { migrateIcons, registerEditorRules } from './editor-rules';
import { ensurePlaceholderImage } from './placeholder-image';
import { registerOverviewRoute } from './overview';
import { catalogNeedsSeed, clean, markCatalogSeeded, seedLocalized, syncNewTranslations } from './seed-sync';
import { assertProductionEnv } from './production-env';
import { registerTourStatusGuard } from './tour-status';
import { migrateTourBody } from './tour-body';
import { migrateWhatsapp2 } from './phone2';
import { migrateOrderFromOne, seedOrderShift } from './order-from-one';
import { registerPlaceholderGuard } from './placeholders';
import { LOCALE_NAMES, configureContentManager } from './content-manager';
import { backfillSortKeys, registerSortKey } from './sort-key';

const PUBLIC_ACTIONS = [
  'api::destination.destination.find',
  'api::destination.destination.findOne',
  'api::tour.tour.find',
  'api::tour.tour.findOne',
  ...['site-setting', 'theme-setting', 'booking-setting', 'form-setting', 'navigation'].map((n) => `api::${n}.${n}.find`),
  ...['translation', 'media-slot', 'page', 'blog-post', 'blog-category', 'blog-author', 'product'].flatMap((n) => [
    `api::${n}.${n}.find`,
    `api::${n}.${n}.findOne`,
  ]),
];

const LOCALES = ['en', 'es'] as const;

async function ensureLocales(strapi: Core.Strapi) {
  const service = strapi.plugin('i18n').service('locales');
  const existing: Array<{ code: string }> = await service.find();
  for (const code of LOCALES) {
    if (!existing.some((l) => l.code === code)) {
      await service.create({ code, name: LOCALE_NAMES[code], isDefault: code === 'en' });
      strapi.log.info(`[bootstrap] locale "${code}" created`);
    }
  }
}

async function grantPublicPermissions(strapi: Core.Strapi) {
  const role = await strapi.db.query('plugin::users-permissions.role').findOne({ where: { type: 'public' } });
  if (!role) {
    strapi.log.warn('[bootstrap] public role not found; permissions not granted');
    return;
  }
  const permQuery = strapi.db.query('plugin::users-permissions.permission');
  for (const action of PUBLIC_ACTIONS) {
    const found = await permQuery.findOne({ where: { action, role: role.id } });
    if (!found) {
      await permQuery.create({ data: { action, role: role.id } });
      strapi.log.info(`[bootstrap] public permission granted: ${action}`);
    }
  }

  // users-permissions ships the Public role with register, login and password-reset routes; anyone could
  // create an account. The Public role is exactly PUBLIC_ACTIONS.
  const { count } = (await permQuery.deleteMany({ where: { role: role.id, action: { $notIn: PUBLIC_ACTIONS } } })) as { count: number };
  if (count) strapi.log.info(`[bootstrap] ${count} extra public permission(s) removed`);
}

const items = (list: string[] = []) => list.filter(Boolean).map((text) => ({ text }));
const features = (list: any[] = []) => list.map((f) => clean({ icon: f.icon, title: f.title, body: f.body }));

async function seedExtras(strapi: Core.Strapi, source: string) {
  const catalog = JSON.parse(fs.readFileSync(source, 'utf8'));

  if ((await strapi.documents('api::translation.translation' as any).count({ locale: 'en' })) === 0) {
    const rows = (catalog.translations ?? []).map(({ i18n, ...base }: any) => ({
      base: clean(base), i18n, publish: false,
    }));
    await seedLocalized(strapi, 'api::translation.translation', rows);
    strapi.log.info(`[seed] ${rows.length} translations created`);
  }

  if ((await strapi.documents('api::media-slot.media-slot' as any).count({ locale: 'en' })) === 0) {
    const rows = (catalog.mediaSlots ?? []).map(({ key, ...rest }: any) => ({
      base: clean({ key, ...rest }), i18n: { en: {}, es: {} }, publish: false,
    }));
    await seedLocalized(strapi, 'api::media-slot.media-slot', rows);
    strapi.log.info(`[seed] ${rows.length} media slots created`);
  }

  if ((await strapi.documents('api::page.page' as any).count({ locale: 'en' })) === 0) {
    // Hub pages go live; the legal texts are seeded empty and stay drafts until someone writes and publishes them.
    const rows = (catalog.pages ?? []).map((p: any) => ({ base: { slug: p.slug }, i18n: p.i18n, publish: ['blog', 'products'].includes(p.slug) }));
    await seedLocalized(strapi, 'api::page.page', rows);
    strapi.log.info(`[seed] ${rows.length} pages created`);
  }
}

function seedSource(): string | null {
  const file = path.join(__dirname, '..', '..', 'seed', 'catalog.json');
  const altFile = path.join(process.cwd(), 'seed', 'catalog.json');
  const source = fs.existsSync(file) ? file : altFile;
  return fs.existsSync(source) ? source : null;
}

/**
 * Editor permissions per content type. Strapi's built-in Editor has no locales on its permissions (so every list
 * comes back empty on a fresh database), and can delete everything. Only a Super Admin deletes tours, destinations and pages; company data, colors,
 * booking rules, forms and menus (the `Sitio` group) are not the Editor's. Applied once; an admin can change the
 * role from Settings > Roles afterwards and the change is kept.
 */
const EDITOR_RIGHTS: Record<string, string[]> = {
  'api::tour.tour': ['create', 'read', 'update', 'publish'],
  'api::destination.destination': ['create', 'read', 'update', 'publish'],
  'api::page.page': ['create', 'read', 'update', 'publish'],
  'api::blog-post.blog-post': ['create', 'read', 'update', 'delete', 'publish'],
  'api::blog-author.blog-author': ['create', 'read', 'update', 'delete'],
  // Sections are a fixed list the website knows by slug: renamed, never created or deleted here.
  'api::blog-category.blog-category': ['read', 'update'],
  'api::product.product': ['create', 'read', 'update', 'delete', 'publish'],
  // Seeded rows the website looks up by key: edited, never created or deleted here.
  'api::translation.translation': ['read', 'update'],
  'api::media-slot.media-slot': ['read', 'update'],
};

async function restrictEditorRole(strapi: Core.Strapi) {
  const store = strapi.store({ type: 'plugin', name: 'desertica', key: 'editor-permissions' });
  if (await store.get({})) return;

  const role = await strapi.db.query('admin::role').findOne({ where: { code: 'strapi-editor' } });
  if (!role) return;

  // assignPermissions replaces the whole set: keep what is not content-manager (media library, plugins).
  const prefix = 'plugin::content-manager.explorer.';
  const kept = (await strapi.db.query('admin::permission').findMany({ where: { role: role.id } }))
    .filter((p: any) => !p.action.startsWith(prefix))
    .map(({ action, subject, properties, conditions }: any) => ({ action, subject, properties, conditions }));
  const explicit = Object.entries(EDITOR_RIGHTS).flatMap(([subject, actions]) =>
    actions.map((action) => ({ action: `${prefix}${action}`, subject, properties: { locales: [...LOCALES] }, conditions: [] })),
  );
  await strapi.service('admin::role').assignPermissions(role.id, [...kept, ...explicit]);
  await store.set({ value: { done: true } });
  strapi.log.info(`[bootstrap] Editor role: ${explicit.length} content permission(s) set`);
}

/**
 * `restrictEditorRole` runs once, so a content type added later (blog sections and authors) gets no Editor permission on an
 * existing database. Adds the `EDITOR_RIGHTS` of every type the role has no permission on yet, with its full field list.
 * A type an admin later configured by hand already has permissions and is left alone.
 */
async function grantEditorNewTypes(strapi: Core.Strapi) {
  const role = await strapi.db.query('admin::role').findOne({ where: { code: 'strapi-editor' } });
  if (!role) return;
  const prefix = 'plugin::content-manager.explorer.';
  const all: any[] = await strapi.db.query('admin::permission').findMany({ where: { role: role.id } });
  const missing = Object.keys(EDITOR_RIGHTS).filter((subject) => strapi.contentTypes[subject as keyof typeof strapi.contentTypes] && !all.some((p) => p.subject === subject));
  if (!missing.length) return;
  const nested = (subject: string): string[] =>
    strapi.service('admin::content-type').getNestedFields(strapi.contentTypes[subject as keyof typeof strapi.contentTypes], { components: strapi.components, nestingLevel: 15 });
  const added = missing.flatMap((subject) =>
    EDITOR_RIGHTS[subject]!.map((action) => ({
      action: `${prefix}${action}`,
      subject,
      properties: { locales: [...LOCALES], ...(['create', 'read', 'update'].includes(action) ? { fields: nested(subject) } : {}) },
      conditions: [],
    })),
  );
  const kept = all.map(({ action, subject, properties, conditions }: any) => ({ action, subject, properties, conditions }));
  await strapi.service('admin::role').assignPermissions(role.id, [...kept, ...added]);
  strapi.log.info(`[bootstrap] Editor role: ${added.length} permission(s) added for ${missing.join(', ')}`);
}

/** The blog sections the website gives their own block to (by slug). Created once, when there is none; the team renames them. */
export const BLOG_SECTIONS = [
  { slug: 'fun-facts', en: 'Fun facts', es: 'Curiosidades' },
  { slug: 'where-to-eat', en: 'Where to eat', es: 'Dónde comer' },
  { slug: 'travel-tips', en: 'Travel tips', es: 'Consejos de viaje' },
  { slug: 'stories', en: 'Stories', es: 'Historias' },
  { slug: 'events', en: 'Events', es: 'Eventos' },
  { slug: 'news', en: 'News', es: 'Noticias' },
];

async function ensureBlogSections(strapi: Core.Strapi) {
  if (await strapi.documents('api::blog-category.blog-category' as any).count({ locale: 'en' })) return;
  await seedLocalized(
    strapi,
    'api::blog-category.blog-category',
    BLOG_SECTIONS.map((section, index) => ({
      base: { slug: section.slug, order: index + 1 },
      i18n: { en: { title: section.en }, es: { title: section.es } },
      publish: false,
    })),
  );
  strapi.log.info(`[bootstrap] ${BLOG_SECTIONS.length} blog sections created`);
}

/**
 * The admin form shows a field only when the permission lists it in `properties.fields`. `assignPermissions` stores an
 * empty list when none is given, so the Editor saw every field as "Sin permisos para ver este campo". Fills the list
 * (all fields, components included) on the Editor's content permissions that lack it; idempotent, keeps later changes.
 */
async function fillEditorFields(strapi: Core.Strapi) {
  const role = await strapi.db.query('admin::role').findOne({ where: { code: 'strapi-editor' } });
  if (!role) return;
  const prefix = 'plugin::content-manager.explorer.';
  const all: any[] = await strapi.db.query('admin::permission').findMany({ where: { role: role.id } });
  const needsFields = (p: any) => ['create', 'read', 'update'].includes(String(p.action).slice(prefix.length)) && p.action.startsWith(prefix) && !p.properties?.fields?.length;
  if (!all.some(needsFields)) return;
  const nested = (subject: string) =>
    strapi.service('admin::content-type').getNestedFields(strapi.contentTypes[subject as keyof typeof strapi.contentTypes], { components: strapi.components, nestingLevel: 15 });
  const permissions = all.map(({ action, subject, properties, conditions }: any) => ({
    action, subject, conditions, properties: needsFields({ action, properties }) && strapi.contentTypes[subject as keyof typeof strapi.contentTypes] ? { ...properties, fields: nested(subject) } : properties,
  }));
  await strapi.service('admin::role').assignPermissions(role.id, permissions);
  strapi.log.info('[bootstrap] Editor role: field lists filled in');
}

/**
 * A field added to a schema later (e.g. `tour.body`) is not in the Editor's field lists, so the form would hide it.
 * Appends the fields that are new since the last boot to each Editor permission that has a list; a field an admin
 * removed by hand stays removed (only fields never seen before are added).
 */
async function topUpEditorFields(strapi: Core.Strapi) {
  const role = await strapi.db.query('admin::role').findOne({ where: { code: 'strapi-editor' } });
  if (!role) return;
  const store = strapi.store({ type: 'plugin', name: 'desertica', key: 'editor-known-fields' });
  const known = ((await store.get({})) as Record<string, string[]> | null) ?? {};
  const prefix = 'plugin::content-manager.explorer.';
  const all: any[] = await strapi.db.query('admin::permission').findMany({ where: { role: role.id } });
  const nested = (subject: string): string[] =>
    strapi.service('admin::content-type').getNestedFields(strapi.contentTypes[subject as keyof typeof strapi.contentTypes], { components: strapi.components, nestingLevel: 15 });
  const next: Record<string, string[]> = {};
  let changed = false;
  const permissions = all.map(({ action, subject, properties, conditions }: any) => {
    const model = strapi.contentTypes[subject as keyof typeof strapi.contentTypes];
    if (!model || !String(action).startsWith(prefix) || !properties?.fields?.length) return { action, subject, properties, conditions };
    next[subject] = nested(subject);
    // First run: nothing was seen yet, so every missing field is added (the lists were complete before).
    const fresh = next[subject].filter((f) => !known[subject]?.includes(f) && !properties.fields.includes(f));
    if (!fresh.length) return { action, subject, properties, conditions };
    changed = true;
    return { action, subject, conditions, properties: { ...properties, fields: [...properties.fields, ...fresh] } };
  });
  if (changed) {
    await strapi.service('admin::role').assignPermissions(role.id, permissions);
    strapi.log.info('[bootstrap] Editor role: new fields added to the field lists');
  }
  await store.set({ value: { ...known, ...next } });
}

/** The panel is for Spanish-speaking editors; accounts still on Strapi's English default move to Spanish once. */
async function defaultAdminLanguage(strapi: Core.Strapi) {
  const store = strapi.store({ type: 'plugin', name: 'desertica', key: 'admin-language' });
  if (await store.get({})) return;

  const users = await strapi.db.query('admin::user').findMany({ where: { $or: [{ preferedLanguage: null }, { preferedLanguage: 'en' }] } });
  for (const user of users) await strapi.db.query('admin::user').update({ where: { id: user.id }, data: { preferedLanguage: 'es' } });
  await store.set({ value: { done: true } });
  strapi.log.info(`[bootstrap] Admin language: ${users.length} account(s) set to Spanish`);
}

async function seedCatalog(strapi: Core.Strapi) {
  if (process.env.SEED_ON_EMPTY === 'false') return;

  const destUid = 'api::destination.destination';
  const tourUid = 'api::tour.tour';
  const settingUid = 'api::site-setting.site-setting';

  const source = seedSource();
  if (!source) {
    strapi.log.warn('[seed] seed/catalog.json not found; skipping');
    return;
  }

  // shortcut: tours are seeded inside the destinations branch, so a crash between them leaves a catalog without tours; upgrade by seeding tours on their own count.
  if (await catalogNeedsSeed(strapi, destUid)) {
    const catalog = JSON.parse(fs.readFileSync(source, 'utf8'));
    strapi.log.info('[seed] seeding catalog...');

    const destinationShift = seedOrderShift(catalog.destinations.map((d: any) => d.order));
    const tourShift = seedOrderShift(catalog.tours.map((t: any) => t.order));
    const destinationIds = new Map<string, string>();
    for (const d of catalog.destinations) {
      const base = clean({
        slug: d.slug,
        order: d.order === undefined ? undefined : d.order + destinationShift,
        footerOrder: d.footerOrder,
        showInFooter: d.showInFooter,
        imageUrl: d.imageUrl,
      });
      const created = await strapi.documents(destUid).create({
        locale: 'en',
        status: 'published',
        data: { ...base, ...clean(d.i18n.en) } as any,
      });
      await strapi.documents(destUid).update({
        documentId: created.documentId,
        locale: 'es',
        status: 'published',
        data: { ...base, ...clean(d.i18n.es) } as any,
      });
      destinationIds.set(d.slug, created.documentId);
    }

    for (const t of catalog.tours) {
      const destinationId = destinationIds.get(t.destination);
      const base = clean({
        slug: t.slug,
        order: t.order === undefined ? undefined : t.order + tourShift,
        featured: t.featured,
        imageUrl: t.imageUrl,
        galleryUrls: t.galleryUrls,
        itineraryFileUrl: t.itineraryFileUrl,
      });
      const localized = (l: any) =>
        clean({
          title: l.title,
          description: l.description,
          lead: l.lead,
          seoTitle: l.seoTitle,
          seoDescription: l.seoDescription,
          assurances: features(l.assurances),
          paragraphs: items(l.paragraphs),
          expandedParagraphs: items(l.expandedParagraphs),
          termsSummary: l.termsSummary,
          videos: (l.videos ?? []).map((v: any) => clean({ posterUrl: v.posterUrl, webmUrl: v.webmUrl, mp4Url: v.mp4Url })),
          practices: features(l.practices),
          itinerary: (l.itinerary ?? []).map((s: any) => clean({ imageUrl: s.imageUrl, title: s.title, body: s.body, expandedBody: s.expandedBody })),
          included: items(l.included),
          excluded: items(l.excluded),
          pack: items(l.pack),
          notes: items(l.notes),
        });
      const relation = destinationId ? { destination: { connect: [{ documentId: destinationId }] } } : {};
      const created = await strapi.documents(tourUid).create({
        locale: 'en',
        status: 'published',
        data: { ...base, ...localized(t.i18n.en), ...relation } as any,
      });
      await strapi.documents(tourUid).update({
        documentId: created.documentId,
        locale: 'es',
        status: 'published',
        data: { ...base, ...localized(t.i18n.es), ...relation } as any,
      });
    }
    strapi.log.info(`[seed] created ${catalog.destinations.length} destinations and ${catalog.tours.length} tours`);
  }
  // Also marks databases that already had a catalog before the mark existed.
  await markCatalogSeeded(strapi);

  await seedExtras(strapi, source);

  await seedSingles(strapi, source);
}

/** Single types are seeded once: a missing document means "never seeded". */
async function seedSingles(strapi: Core.Strapi, source: string) {
  const catalog = JSON.parse(fs.readFileSync(source, 'utf8'));
  const exists = (uid: string, locale?: string) =>
    strapi.documents(uid as any).findFirst(locale ? { locale } : {});

  // seed/catalog.json may still carry data that moved to the backoffice (fiscal identity, booking rules); it is not seeded here.
  const moved = ['legalName', 'ruc', 'depositRate', 'availabilityMonths', 'adultsMin', 'childrenMin', 'peopleMax'];
  const kept = (o: Record<string, any>) => clean(Object.fromEntries(Object.entries(o).filter(([k]) => !moved.includes(k))));

  const siteUid = 'api::site-setting.site-setting';
  if (catalog.siteSetting && !(await exists(siteUid))) {
    await strapi.documents(siteUid).create({ data: kept(catalog.siteSetting) as any });
    strapi.log.info('[seed] site-setting created');
  }

  const palette = (p: Record<string, any> = {}) => clean(p);
  const themeUid = 'api::theme-setting.theme-setting';
  if (catalog.themeSetting && !(await exists(themeUid))) {
    const { light, dark, ...rest } = catalog.themeSetting;
    await strapi.documents(themeUid).create({ data: { ...clean(rest), light: palette(light), dark: palette(dark) } as any });
    strapi.log.info('[seed] theme-setting created');
  }

  const formUid = 'api::form-setting.form-setting';
  if (catalog.formSetting && !(await exists(formUid))) {
    await strapi.documents(formUid).create({ data: clean(catalog.formSetting) as any });
    strapi.log.info('[seed] form-setting created');
  }

  const bookingUid = 'api::booking-setting.booking-setting';
  if (catalog.bookingSetting && !(await exists(bookingUid, 'en'))) {
    const { i18n, ...base } = catalog.bookingSetting;
    const localized = (l: any) => ({ assurances: features(l.assurances) });
    const created = await strapi.documents(bookingUid).create({ locale: 'en', data: { ...kept(base), ...localized(i18n.en) } as any });
    await strapi.documents(bookingUid).update({ documentId: created.documentId, locale: 'es', data: { ...kept(base), ...localized(i18n.es) } as any });
    strapi.log.info('[seed] booking-setting created');
  }

  const navUid = 'api::navigation.navigation';
  if (catalog.navigation && !(await exists(navUid, 'en'))) {
    const links = (list: any[] = []) => list.map((l) => clean({ label: l.label, path: l.path, fragment: l.fragment, kind: l.kind }));
    const localized = (l: any) =>
      clean({
        headerLinks: links(l.headerLinks),
        footerBrandLinks: links(l.footerBrandLinks),
        footerLegalLinks: links(l.footerLegalLinks),
        planTripLabel: l.planTripLabel,
        planTripPath: l.planTripPath,
      });
    const { i18n } = catalog.navigation;
    const created = await strapi.documents(navUid).create({ locale: 'en', data: localized(i18n.en) as any });
    await strapi.documents(navUid).update({ documentId: created.documentId, locale: 'es', data: localized(i18n.es) as any });
    strapi.log.info('[seed] navigation created');
  }
}

/** Legal texts moved to the backoffice (API `LegalDocument`): their CMS pages are deleted, once per database. */
const MOVED_LEGAL_SLUGS = ['terms', 'privacy', 'cancellation', 'cookies', 'conduct'];

async function removeMovedLegalPages(strapi: Core.Strapi) {
  const store = strapi.store({ type: 'plugin', name: 'desertica', key: 'legal-pages-removed' });
  if (await store.get({})) return;
  const pages = strapi.documents('api::page.page' as any) as any;
  const ids = new Set<string>();
  for (const locale of ['en', 'es']) {
    const found: { documentId: string }[] = await pages.findMany({ locale, status: 'draft', filters: { slug: { $in: MOVED_LEGAL_SLUGS } }, fields: ['slug'], limit: 50 });
    for (const page of found) ids.add(page.documentId);
  }
  for (const documentId of ids) await pages.delete({ documentId, locale: '*' });
  strapi.log.info(`[bootstrap] ${ids.size} legal pages removed (they live in the backoffice now)`);
  await store.set({ value: { done: true } });
}

export default {
  register({ strapi }: { strapi: Core.Strapi }) {
    registerTranslateRoute(strapi);
    registerOverviewRoute(strapi);
    registerPlaceholderGuard(strapi);
    registerEditorRules(strapi);
    registerAutoTranslate(strapi);
    registerSortKey(strapi);
    registerTourStatusGuard(strapi);
    // Server side twin of `register()` in src/admin/app.tsx. The stored value is a plain string.
    strapi.customFields.register({ name: 'focus-select', type: 'string' });
    strapi.customFields.register({ name: 'icon-picker', type: 'enumeration' }); // keeps the `enum` list of the attribute
    assertProductionEnv(process.env);
  },

  async bootstrap({ strapi }: { strapi: Core.Strapi }) {
    try {
      await ensureLocales(strapi);
    } catch (error) {
      strapi.log.error(`[bootstrap] ensureLocales failed: ${(error as Error).message}`);
    }
    try {
      await grantPublicPermissions(strapi);
    } catch (error) {
      strapi.log.error(`[bootstrap] permissions failed: ${(error as Error).message}`);
    }
    try {
      await restrictEditorRole(strapi);
    } catch (error) {
      strapi.log.error(`[bootstrap] editor role failed: ${(error as Error).message}`);
    }
    try {
      await grantEditorNewTypes(strapi);
    } catch (error) {
      strapi.log.error(`[bootstrap] editor permissions for new types failed: ${(error as Error).message}`);
    }
    try {
      await fillEditorFields(strapi);
    } catch (error) {
      strapi.log.error(`[bootstrap] editor fields failed: ${(error as Error).message}`);
    }
    try {
      await topUpEditorFields(strapi);
    } catch (error) {
      strapi.log.error(`[bootstrap] editor field top-up failed: ${(error as Error).message}`);
    }
    try {
      await defaultAdminLanguage(strapi);
    } catch (error) {
      strapi.log.error(`[bootstrap] admin language failed: ${(error as Error).message}`);
    }
    try {
      await configureContentManager(strapi);
    } catch (error) {
      strapi.log.error(`[bootstrap] content-manager config failed: ${(error as Error).message}`);
    }
    try {
      await seedCatalog(strapi);
    } catch (error) {
      strapi.log.error(`[seed] failed (boot continues): ${(error as Error).stack ?? error}`);
    }
    if (process.env.SEED_SAMPLE_TOUR === 'true') {
      try {
        await ensureSampleTour(strapi);
      } catch (error) {
        strapi.log.error(`[seed] sample tour failed (boot continues): ${(error as Error).stack ?? error}`);
      }
    }
    try {
      await migrateIcons(strapi);
    } catch (error) {
      strapi.log.error(`[bootstrap] icon migration failed (boot continues): ${(error as Error).message}`);
    }
    try {
      await migrateOrderFromOne(strapi);
    } catch (error) {
      strapi.log.error(`[bootstrap] order migration failed (boot continues): ${(error as Error).message}`);
    }
    try {
      await migrateWhatsapp2(strapi);
    } catch (error) {
      strapi.log.error(`[bootstrap] second phone migration failed (boot continues): ${(error as Error).message}`);
    }
    try {
      await migrateTourBody(strapi);
    } catch (error) {
      strapi.log.error(`[bootstrap] tour body migration failed (boot continues): ${(error as Error).message}`);
    }
    try {
      await ensurePlaceholderImage(strapi);
    } catch (error) {
      strapi.log.error(`[seed] placeholder image failed (boot continues): ${(error as Error).message}`);
    }
    try {
      await syncNewTranslations(strapi, seedSource());
    } catch (error) {
      strapi.log.error(`[seed] translation sync failed (boot continues): ${(error as Error).stack ?? error}`);
    }
    try {
      await backfillSortKeys(strapi);
    } catch (error) {
      strapi.log.error(`[bootstrap] sortKey backfill failed (boot continues): ${(error as Error).message}`);
    }
    try {
      await removeMovedLegalPages(strapi);
    } catch (error) {
      strapi.log.error(`[bootstrap] legal page removal failed (boot continues): ${(error as Error).message}`);
    }
    try {
      await ensureBlogSections(strapi);
    } catch (error) {
      strapi.log.error(`[bootstrap] blog sections failed (boot continues): ${(error as Error).message}`);
    }
  },
};
