import { Link } from 'react-router-dom';

export default function Privacy() {
  return (
    <div className="page narrow prose">
      <p>
        <Link to="/">← Tripics</Link>
      </p>
      <h1>Privacy</h1>
      <p>Tripics makes private photo albums for trips. Anyone with a Google account can create a trip and invite friends. Only invited people can see it.</p>
      <h2>What we collect</h2>
      <ul>
        <li>
          <strong>Google sign-in:</strong> your name, email address and profile photo.
        </li>
        <li>
          <strong>Google Drive, only if you create trips:</strong> permission to store files in your Drive (the narrow <code>drive.file</code> scope). Tripics can only see files it created there, never the rest of your Drive. The connection key is stored encrypted.
        </li>
        <li>
          <strong>Photos and videos you upload:</strong> the unchanged originals go to the trip owner's Google Drive. The Tripics server keeps smaller copies for viewing, plus the date, camera and location saved inside each file.
        </li>
        <li>
          <strong>Face data, only in trips where the owner turns on face grouping:</strong> the server finds faces and creates a list of 512 numbers per face, used only to group the same person within that one trip. A selfie used for search is not saved. Faces are never compared across trips, never shared, and no age, gender or emotion data is created.
        </li>
        <li>
          <strong>How much data you use:</strong> daily upload and download totals, kept for 30 days, to stop abuse.
        </li>
      </ul>
      <h2>Who can see it</h2>
      <p>
        Only members of a trip can see it in Tripics. The trip owner also has the originals in their Drive. The person who runs this site can see names, emails and how much data each account uses, but the app does not show them other people's trips. Because they run the server, they could technically reach the smaller copies and face data stored on it.
      </p>
      <h2>Your choices</h2>
      <ul>
        <li>Leave yourself out of face grouping in a trip's Members tab. If you marked yourself with "This is me", your face data there is deleted.</li>
        <li>Delete your own uploads at any time, or leave a trip.</li>
        <li>Disconnect Google Drive in Settings. Your files stay in your Drive.</li>
        <li>Delete your account in Settings. Your trips, face data and Drive connection are removed from Tripics; originals in your own Drive stay yours. Photos you added to friends' trips stay there without your name unless you delete them first.</li>
        <li>Deleting a trip removes its smaller copies and face data; originals go to the owner's Drive trash. Nightly backups keep names, emails, trip details and face data for up to 14 days longer.</li>
      </ul>
      <h2>Google API data</h2>
      <p>Tripics' use of information received from Google APIs follows the Google API Services User Data Policy, including the Limited Use requirements. It is never sold or used for ads.</p>
      <h2>Contact</h2>
      <p>Questions or removal requests: contact the person who runs this Tripics site.</p>
    </div>
  );
}
