/**
 * Sounding Out — Firebase config (Jam / multiplayer)
 * ---------------------------------------------------
 * Paste your own Firebase project's web config here to turn Jam live.
 * Until then the app runs offline: sessions, presence and chat stay on
 * this device only, and the Jam tab says so.
 *
 * Collections used: so_sessions, so_profiles, so_projects
 * Realtime Database paths: so_presence/<sessionId>/<uid>, so_chat/<sessionId>
 *
 * Suggested security rules (paste into the Firebase console):
 *
 * // Firestore
 * rules_version = '2';
 * service cloud.firestore {
 *   match /databases/{database}/documents {
 *     match /so_sessions/{id} {
 *       allow read: if request.auth != null;
 *       allow create: if request.auth != null && request.resource.data.creator == request.auth.uid;
 *       allow update: if request.auth != null && request.auth.uid in resource.data.members;
 *     }
 *     match /so_profiles/{uid} {
 *       allow read: if request.auth != null;
 *       allow write: if request.auth != null && request.auth.uid == uid;
 *     }
 *     match /so_projects/{id} {
 *       allow read, write: if request.auth != null && request.auth.uid == resource.data.owner;
 *     }
 *   }
 * }
 *
 * // Realtime Database
 * {
 *   "rules": {
 *     "so_presence": { "$session": { "$uid": { ".read": true, ".write": "auth != null && auth.uid == $uid" } } },
 *     "so_chat": { "$session": { ".read": true, ".write": "auth != null" } }
 *   }
 * }
 */
window.FIREBASE_CONFIG = {
  apiKey: "PASTE_YOURS_HERE",
  authDomain: "PASTE_YOURS_HERE",
  databaseURL: "PASTE_YOURS_HERE",
  projectId: "PASTE_YOURS_HERE",
  storageBucket: "PASTE_YOURS_HERE",
  messagingSenderId: "PASTE_YOURS_HERE",
  appId: "PASTE_YOURS_HERE"
};
