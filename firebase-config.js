/**
 * Sounding Out — Firebase config (Jam / multiplayer)
 * ---------------------------------------------------
 * LIVE since Dec 3, 2026. Project "Sounding Out"
 * (project ID groovelab-coisp — a renamed blank shell, no new project
 * was created; the account was at its 18-project limit).
 * Anonymous sign-in enabled; Firestore + Realtime Database live with
 * the rules below.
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
 *       allow update: if request.auth != null && (request.auth.uid in resource.data.members || (request.auth.uid in request.resource.data.members && resource.data.policy != 'locked' && !(resource.data.policy == 'vote' && resource.data.door == 'recording')) || request.resource.data.diff(resource.data).affectedKeys().hasOnly(['joinReq', 'updatedAt']));
 *     }
 *     match /so_profiles/{uid} {
 *       allow read: if request.auth != null;
 *       allow write: if request.auth != null && request.auth.uid == uid;
 *     }
 *     match /so_projects/{id} {
 *       allow read: if request.auth != null;
 *       allow create: if request.auth != null && request.resource.data.owner == request.auth.uid;
 *       allow update: if request.auth != null && request.auth.uid == resource.data.owner;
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
  apiKey: "AIzaSyDJTyxkbEAZM2pkq_l9LoUlGMcAzmXU_u8",
  authDomain: "groovelab-coisp.firebaseapp.com",
  databaseURL: "https://groovelab-coisp-default-rtdb.firebaseio.com",
  projectId: "groovelab-coisp",
  storageBucket: "groovelab-coisp.firebasestorage.app",
  messagingSenderId: "554931129592",
  appId: "1:554931129592:web:9ce67a3a004346e8fd7f0d"
};
