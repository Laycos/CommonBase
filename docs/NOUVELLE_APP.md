# Mode opératoire : intégrer CommonBase dans une nouvelle app

Procédure à suivre pour chaque nouvelle app Next.js (App Router) déployée sur Vercel.
CommonBase s'installe directement depuis le dépôt GitHub public : aucun token, aucun registre npm.
Pour le détail de l'API, voir [INTEGRATION_GUIDE.md](INTEGRATION_GUIDE.md).

Dans les exemples ci-dessous, remplace `monapp` / `Mon App` par l'identifiant et le nom de ton app.

---

## 1. Installer le paquet

À la racine de l'app :

```bash
npm install github:Laycos/CommonBase#main firebase zod
```

Le `package.json` de l'app contient alors :

```json
"@n4a/commonbase": "github:Laycos/CommonBase#main"
```

npm télécharge le dépôt et construit `dist/` automatiquement (environ 30 s la première fois).
Vercel fait la même chose à chaque build : rien à configurer côté Vercel pour l'installation.

> **Version figée (recommandé en production)** : utilise un tag plutôt que `main`,
> par exemple `github:Laycos/CommonBase#v0.1.0`, pour qu'une évolution de CommonBase
> n'arrive pas dans l'app sans prévenir.

Prérequis : `react` et `react-dom` ≥ 18.2 (une seule copie de React dans l'app), `git` installé sur le poste.

## 2. Variables d'environnement

À mettre dans `.env.local` **et** dans Vercel → Project → Settings → Environment Variables :

```bash
NEXT_PUBLIC_FIREBASE_API_KEY=AIzaSyAOfaR7AcKRVFi-Q8A7i_SaRP8gGsdZJsk
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=commonbase-41489.firebaseapp.com
NEXT_PUBLIC_FIREBASE_PROJECT_ID=commonbase-41489
NEXT_PUBLIC_FIREBASE_APP_ID=1:1003005596563:web:2c65fe3eca2137fe608e66
NEXT_PUBLIC_COMMONBASE_DATABASE_ID=(default)
```

Ces valeurs sont la configuration web **publique** du projet Firebase partagé. Ce ne sont pas des secrets :
la sécurité repose sur les règles Firestore et l'authentification.

## 3. Configuration CommonBase : `lib/commonbase.ts`

Un `appId` **unique par app** (format `^[a-z][a-z0-9-]{1,47}$`, à ne plus changer ensuite)
et un schéma Zod par collection.

```ts
import { z } from "zod";
import type { CommonBaseConfig } from "@n4a/commonbase";

export const taskSchema = z.object({
  title: z.string().min(1),
  done: z.boolean(),
});
export type Task = z.infer<typeof taskSchema>;

export const commonBaseConfig: CommonBaseConfig = {
  appId: "monapp",
  defaultMode: "LOCAL",
  schemas: {
    tasks: { version: 1, schema: taskSchema },
  },
  firebase: {
    apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY!,
    authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN!,
    projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID!,
    appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID!,
  },
  firestoreDatabaseId: process.env.NEXT_PUBLIC_COMMONBASE_DATABASE_ID || "(default)",
};
```

## 4. Provider React

`components/Providers.tsx` :

```tsx
"use client";
import { CommonBaseProvider } from "@n4a/commonbase/react";
import { commonBaseConfig } from "@/lib/commonbase";

export function Providers({ children }: { children: React.ReactNode }) {
  return <CommonBaseProvider config={commonBaseConfig}>{children}</CommonBaseProvider>;
}
```

`app/layout.tsx` : entourer le contenu.

```tsx
import { Providers } from "@/components/Providers";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="fr">
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
```

## 5. Tailwind

Pour que les composants CommonBase (`StorageModeToggle`, `MigrationProgress`) soient stylés,
ajouter dans `tailwind.config.js` :

```js
content: [
  "./app/**/*.{ts,tsx}",
  "./components/**/*.{ts,tsx}",
  "./node_modules/@n4a/commonbase/dist/react/**/*.js",
],
```

## 6. Utiliser les données

```tsx
"use client";
import { useRepository, useCollection, StorageModeToggle } from "@n4a/commonbase/react";
import type { Task } from "@/lib/commonbase";

export default function Page() {
  const tasks = useRepository<Task>("tasks");
  const { items } = useCollection<Task>("tasks");

  return (
    <main>
      <button onClick={() => tasks.create({ title: "Nouvelle tâche", done: false })}>Ajouter</button>
      <ul>
        {items.map((t) => (
          <li key={t.id}>{t.title}</li>
        ))}
      </ul>
      {/* Case « Enable CommonBase Cloud Storage » + migration LOCAL → CLOUD */}
      <StorageModeToggle />
    </main>
  );
}
```

Opérations disponibles sur un repository : `create`, `get`, `update`, `delete`, `list`, `query`, `count`
(voir [TECHNICAL_SPEC.md](TECHNICAL_SPEC.md)).

## 7. Firebase : une fois par nouvelle app

Le mode **Local** fonctionne immédiatement. Pour activer le mode **Cloud** :

1. **Firestore** (console Firebase → Firestore Database → base `(default)`) :
   créer le document `applications/monapp` avec les champs :

   | Champ | Type | Valeur |
   |---|---|---|
   | `status` | string | `active` |
   | `selfEnrollment` | boolean | `true` |
   | `name` | string | `Mon App` |

   Alternative en ligne de commande (compte de service, jamais commité) :
   `npm run admin -- register-app monapp --name "Mon App" --self-enrollment`
   (voir [FIREBASE_SETUP.md](FIREBASE_SETUP.md)).

2. **Authentication → Paramètres → Domaines autorisés** : ajouter le domaine de l'app
   (par exemple `monapp.vercel.app`, plus le domaine personnalisé s'il y en a un).

3. **Index composites** : uniquement si l'app fait des requêtes Cloud qui en ont besoin.
   Les ajouter dans `firebase/firestore.indexes.json` de CommonBase, puis lancer `firebase deploy --only firestore:indexes`.

## 8. Déployer sur Vercel

1. Importer le dépôt de l'app dans Vercel.
2. Ajouter les 5 variables d'environnement de l'étape 2.
3. Déployer. Aucun backend ni Admin SDK n'est nécessaire : tout tourne côté client et en serverless.

---

## Mettre à jour CommonBase dans une app

- **Avec `#main`** : `npm update @n4a/commonbase` (ou supprimer `node_modules/@n4a` et `package-lock.json`, puis `npm install`).
- **Avec un tag** : remplacer `#v0.1.0` par le nouveau tag dans `package.json`, puis `npm install`.

## Checklist rapide

- [ ] `npm install github:Laycos/CommonBase#<tag ou main> firebase zod`
- [ ] Variables `NEXT_PUBLIC_*` dans `.env.local` et sur Vercel
- [ ] `lib/commonbase.ts` avec un `appId` unique et les schémas Zod
- [ ] `CommonBaseProvider` dans `app/layout.tsx`
- [ ] Chemin `node_modules/@n4a/commonbase/dist/react` dans le `content` Tailwind
- [ ] Document `applications/<appId>` créé dans Firestore (`status: active`)
- [ ] Domaine de l'app ajouté dans Firebase Auth → Domaines autorisés
- [ ] Déploiement Vercel testé : mode Local, puis activation du Cloud et migration

## Dépannage

| Symptôme | Cause / solution |
|---|---|
| `Module not found: @n4a/commonbase/react` | L'installation n'a pas construit `dist/`. Supprimer `node_modules/@n4a` et `package-lock.json`, puis `npm install`. |
| Composants CommonBase sans style | Chemin `dist/react` manquant dans le `content` Tailwind. |
| Mode Cloud refusé (`permission-denied`) | Document `applications/<appId>` absent ou `status` différent de `active`. |
| Erreur `auth/unauthorized-domain` | Domaine de l'app absent des domaines autorisés de Firebase Auth. |
| Erreur « Invalid hook call » | Deux copies de React : aligner la version de `react` de l'app (≥ 18.2). |
