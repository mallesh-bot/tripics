import { Link } from 'react-router-dom';

export default function Privacy() {
  return (
    <div className="page narrow prose">
      <p>
        <Link to="/">← Tripics</Link>
      </p>
      <h1>Privacy</h1>
      <p>Tripics is a private, invite-only photo album run by one person (the owner) for their friends and family. It is not a public service.</p>
      <h2>What we collect</h2>
      <ul>
        <li>
          <strong>Google sign-in:</strong> your name, email address and profile photo (scopes <code>openid email profile</code>). Tripics never gets access to your Google Drive, Gmail or contacts.
        </li>
        <li>
          <strong>Photos and videos you upload</strong>, stored unmodified in the owner's Google Drive, plus small thumbnails on the Tripics server.
        </li>
        <li>
          <strong>Face data:</strong> after a photo or video is uploaded, the server finds faces and creates a list of 512 numbers per face. These are used only to find and group the same person within that one trip. A selfie used for search is not saved. They are never compared across trips, never shared, and no age, gender or emotion data is created.
        </li>
      </ul>
      <h2>Who can see it</h2>
      <p>Only members of a trip can see that trip. Files in Drive are never shared publicly; every request is checked against your role in the trip.</p>
      <h2>Your choices</h2>
      <ul>
        <li>Turn off face grouping for yourself in a trip's Members tab. Your face data in that trip is deleted within a minute.</li>
        <li>Delete your own uploads at any time. Ask the trip admin to remove you from a trip.</li>
        <li>Deleting a trip deletes its faces, people and thumbnails; originals go to the owner's Drive trash.</li>
      </ul>
      <h2>Google API data</h2>
      <p>
        The owner's Google Drive access uses the narrow <code>drive.file</code> scope, which only lets Tripics see files it created. Use of information received from Google APIs follows the Google API Services User Data Policy, including the Limited Use requirements.
      </p>
      <h2>Contact</h2>
      <p>Questions or removal requests: contact the owner of this Tripics site.</p>
    </div>
  );
}
