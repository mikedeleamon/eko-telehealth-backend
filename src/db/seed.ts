/**
 * Seed the database with the same Nigeria-flavored demo data the apps used in
 * mock mode, so every screen works immediately against the real backend —
 * plus a wide set of QA test accounts covering every account state and
 * feature scenario in the app (see docs/test-accounts.xlsx for the full
 * matrix of who-tests-what).
 *
 * Run once after `npm run db:push`:  npm run db:seed
 * If you're also testing ICD-10 features (diagnosis coding, problem list,
 * symptom log), run `npm run db:seed:icd10` FIRST — this script references
 * real ICD-10 codes by FK and will fail if that table is empty.
 * Idempotent: it clears the tables first, so it's safe to re-run.
 *
 * Demo logins (all use password: Password123!)
 *   Patient  martin@ekotelehealth.com
 *   Doctor   a.okafor@ekotelehealth.com
 *   Admin    admin@ekotelehealth.com
 * ...and many more QA-scenario accounts — see the console output at the end
 * of a run, or the credentials spreadsheet.
 */
import 'dotenv/config';
import { eq } from 'drizzle-orm';
import { closeDb, getDb } from './client';
import * as s from './schema';
import { hashPassword } from '../lib/password';

const now = Date.now();
const daysAgo = (n: number) => new Date(now - n * 86_400_000);
const hoursAgo = (n: number) => new Date(now - n * 3_600_000);
const minsAgo = (n: number) => new Date(now - n * 60_000);
const daysFromNow = (n: number) => new Date(now + n * 86_400_000);

async function seed() {
  const db = getDb();

  console.log('Clearing existing data…');
  // Children before parents — every table referencing users/doctors/
  // appointments/dependents must be cleared first or the foreign keys block
  // the delete.
  await db.delete(s.auditLog);
  await db.delete(s.callInvites);
  await db.delete(s.messages);
  await db.delete(s.notifications);
  await db.delete(s.earningsLedger);
  await db.delete(s.payouts);
  await db.delete(s.payoutMethods);
  await db.delete(s.symptomLogs);
  await db.delete(s.patientConditions);
  await db.delete(s.prescriptions);
  await db.delete(s.labs);
  await db.delete(s.medicalNotes);
  await db.delete(s.documents);
  await db.delete(s.rosterPatients);
  await db.delete(s.complaints);
  await db.delete(s.promoRedemptions);
  await db.delete(s.payments);
  await db.delete(s.biometrics);
  await db.delete(s.appointments);
  await db.delete(s.conversations);
  await db.delete(s.reviews);
  await db.delete(s.providerApplications);
  await db.delete(s.verificationCodes);
  await db.delete(s.pendingSignups);
  await db.delete(s.dependents);
  await db.delete(s.insuranceInfo);
  await db.delete(s.pharmacyPreferences);
  await db.delete(s.userSettings);
  await db.delete(s.platformSettings);
  await db.delete(s.promoCodes);
  await db.delete(s.currencies);
  await db.delete(s.contentBlocks);
  await db.delete(s.pharmacies);
  await db.delete(s.doctorAvailability);
  await db.delete(s.doctors);
  await db.delete(s.users);

  const passwordHash = await hashPassword('Password123!');

  console.log('Seeding users…');
  const insertedUsers = await db
    .insert(s.users)
    .values([
      { firstName: 'Martin', lastName: 'Doe', email: 'martin@ekotelehealth.com', phone: '2348012345678', passwordHash, accountType: 'Patient', status: 'active', emailVerified: true, govIdStatus: 'verified', govIdFileName: 'martin-national-id.pdf' },
      { firstName: 'Amara', lastName: 'Okafor', email: 'a.okafor@ekotelehealth.com', passwordHash, accountType: 'Doctor', status: 'active', emailVerified: true },
      { firstName: 'Eko', lastName: 'Admin', email: 'admin@ekotelehealth.com', passwordHash, accountType: 'Admin', status: 'active', emailVerified: true },
      { firstName: 'Ngozi', lastName: 'Nwosu', email: 'ngozi.n@gmail.com', passwordHash, accountType: 'Patient', status: 'active', emailVerified: true, govIdStatus: 'pending', govIdFileName: 'ngozi-drivers-license.pdf' },
      { firstName: 'Chinedu', lastName: 'Eze', email: 'c.eze@ekotelehealth.com', passwordHash, accountType: 'Doctor', status: 'active', emailVerified: true },
      { firstName: 'Tunde', lastName: 'Bakare', email: 'tunde.b@yahoo.com', passwordHash, accountType: 'Patient', status: 'suspended', emailVerified: true },
      { firstName: 'Emeka', lastName: 'Obi', email: 'emeka.obi@gmail.com', passwordHash, accountType: 'Patient', status: 'active', emailVerified: true },
      // --- New QA-scenario accounts below ---
      // Nurse & Therapist provider types (Batch 3) — approved, fully bookable.
      { firstName: 'Chiamaka', lastName: 'Nwachukwu', email: 'nurse.chiamaka@ekotelehealth.com', phone: '2348056789012', passwordHash, accountType: 'Provider', status: 'active', emailVerified: true },
      { firstName: 'Yusuf', lastName: 'Balogun', email: 'therapist.yusuf@ekotelehealth.com', phone: '2348067890123', passwordHash, accountType: 'Provider', status: 'active', emailVerified: true },
      // Self-signed-up provider whose application is still pending review —
      // logs in fine but has no bookable profile yet (tests the "application
      // under review" state on ProviderApplyScreen).
      { firstName: 'Ifeoma', lastName: 'Chukwu', email: 'dr.ifeoma@ekotelehealth.com', phone: '2348078901234', passwordHash, accountType: 'Provider', status: 'active', emailVerified: true },
      // Provider whose application was rejected — no doctors row, ever.
      { firstName: 'Segun', lastName: 'Adekunle', email: 'therapist.segun@ekotelehealth.com', phone: '2348089012345', passwordHash, accountType: 'Provider', status: 'active', emailVerified: true },
      // Patient with login 2FA enabled — exercises the email-challenge step
      // of /auth/login rather than an immediate session.
      { firstName: 'Funke', lastName: 'Adisa', email: 'funke.adisa@gmail.com', phone: '2348023456789', passwordHash, accountType: 'Patient', status: 'active', emailVerified: true, twoFactorEnabled: true },
      // Patient whose government ID was reviewed and rejected.
      { firstName: 'Blessing', lastName: 'Eze', email: 'blessing.eze@gmail.com', passwordHash, accountType: 'Patient', status: 'active', emailVerified: true, govIdStatus: 'rejected' },
      // Patient with an unverified phone (phoneVerified defaults true for
      // seeded rows everywhere else — this one deliberately doesn't).
      { firstName: 'Ifeanyi', lastName: 'Chukwu', email: 'ifeanyi.c@gmail.com', phone: '2348090123456', passwordHash, accountType: 'Patient', status: 'active', emailVerified: true, phoneVerified: false },
    ])
    .returning();
  const userByEmail = Object.fromEntries(insertedUsers.map((u) => [u.email, u] as const));
  const martin = userByEmail['martin@ekotelehealth.com'];
  const adminUser = userByEmail['admin@ekotelehealth.com'];
  const amaraUser = userByEmail['a.okafor@ekotelehealth.com'];
  const chineduUser = userByEmail['c.eze@ekotelehealth.com'];
  const ngozi = userByEmail['ngozi.n@gmail.com'];
  const emeka = userByEmail['emeka.obi@gmail.com'];
  const chiamakaUser = userByEmail['nurse.chiamaka@ekotelehealth.com'];
  const yusufUser = userByEmail['therapist.yusuf@ekotelehealth.com'];
  const ifeomaUser = userByEmail['dr.ifeoma@ekotelehealth.com'];
  const segunUser = userByEmail['therapist.segun@ekotelehealth.com'];
  const funke = userByEmail['funke.adisa@gmail.com'];
  const blessing = userByEmail['blessing.eze@gmail.com'];
  const ifeanyi = userByEmail['ifeanyi.c@gmail.com'];

  console.log('Seeding dependents…');
  const insertedDependents = await db
    .insert(s.dependents)
    .values([
      // Martin's daughter — makes appointments.dependentId, and every
      // dependent-scoped prescription/lab/note field, reachable in the demo.
      { userId: martin.id, firstName: 'Ada', lastName: 'Doe', dob: '14-03-2019', relationship: 'Daughter' },
    ])
    .returning();
  const adaDoe = insertedDependents[0];

  console.log('Seeding doctors…');
  const insertedDoctors = await db
    .insert(s.doctors)
    .values([
      { userId: amaraUser.id, name: 'Dr. Amara Okafor MD', specialty: 'Therapist, Primary care doctor', category: 'Primary Care', rating: 4.9, reviews: 79, location: 'Victoria Island, Lagos', fee: '₦15,000', available: true, nextAvailable: '29, June', canProvideInHome: true, spokenLanguages: ['English', 'Igbo'], patientCount: 1240, yearsExperience: 9 },
      { userId: chineduUser.id, name: 'Dr. Chinedu Eze MD', specialty: 'Eye Specialist, Eye Doctor', category: 'Eye Doctor', rating: 4.9, reviews: 79, location: 'Ikeja, Lagos', fee: '₦22,000', available: true, nextAvailable: '29, June', spokenLanguages: ['English', 'Yoruba', 'Pidgin'], patientCount: 860, yearsExperience: 6 },
      { name: 'Dr. Funmilayo Adeyemi', specialty: 'OBGYN Specialist', category: 'OBGYN', rating: 4.7, reviews: 213, location: 'Garki, Abuja', fee: '₦28,000', available: false, nextAvailable: '2, July', spokenLanguages: ['English', 'Yoruba'], patientCount: 3100, yearsExperience: 14 },
      { name: 'Dr. James Whitfield MD', specialty: 'Cardiologist, Internal Medicine', category: 'Cardiology', rating: 4.6, reviews: 87, location: 'London, UK · Remote', fee: '₦38,000', available: true, nextAvailable: '30, June', spokenLanguages: ['English'], patientCount: 640, yearsExperience: 18 },
      { name: 'Dr. Aisha Bello MD', specialty: 'Dermatologist', category: 'Dermatology', rating: 4.9, reviews: 301, location: 'Port Harcourt, Rivers', fee: '₦20,000', available: true, nextAvailable: '1, July', canProvideInHome: true, spokenLanguages: ['English', 'Hausa', 'Pidgin'], patientCount: 4200, yearsExperience: 11 },
      // Nurse — Home Visit is the primary modality for this provider type
      // (locked product decision), so canProvideInHome is granted on approval.
      { userId: chiamakaUser.id, name: 'Nurse Chiamaka Nwachukwu', specialty: 'Registered Nurse, Home Care', category: 'Nursing', rating: 4.8, reviews: 34, location: 'Yaba, Lagos', fee: '₦8,000', available: true, nextAvailable: '30, June', canProvideInHome: true, spokenLanguages: ['English', 'Igbo'], providerType: 'Nurse', patientCount: 210, yearsExperience: 5 },
      // Therapist — can author notes but cannot prescribe or order labs
      // (conservative capability matrix, see lib/providerCapabilities.ts).
      // patientCount/yearsExperience deliberately left at their zero default —
      // a newly-approved provider with no track record yet, exercising that
      // starting state alongside the others' populated numbers.
      { userId: yusufUser.id, name: 'Yusuf Balogun, LCSW', specialty: 'Clinical Psychologist, Therapist', category: 'Therapy', rating: 4.9, reviews: 58, location: 'Ikoyi, Lagos', fee: '₦18,000', available: true, nextAvailable: '1, July', spokenLanguages: ['English', 'Yoruba'], providerType: 'Therapist' },
    ])
    .returning();
  const docByName = Object.fromEntries(insertedDoctors.map((d) => [d.name, d] as const));
  const amara = docByName['Dr. Amara Okafor MD'];
  const chinedu = docByName['Dr. Chinedu Eze MD'];
  const funmi = docByName['Dr. Funmilayo Adeyemi'];
  const whitfield = docByName['Dr. James Whitfield MD'];
  const aisha = docByName['Dr. Aisha Bello MD'];
  const chiamaka = docByName['Nurse Chiamaka Nwachukwu'];
  const yusuf = docByName['Yusuf Balogun, LCSW'];

  console.log('Seeding pharmacy directory…');
  const insertedPharmacies = await db
    .insert(s.pharmacies)
    .values([
      // In-network, active — the referral target for the fulfillment-lifecycle
      // scenarios below (Batch 4) and for Ngozi's in-network preferred pharmacy.
      { name: 'MedPlus Pharmacy', address: '17 Adeola Odeku St, Victoria Island, Lagos', phone: '+2348012345678', email: 'vi@medplus.example', active: true },
      // Admin-deactivated — proves prescriptions can't be referred here and
      // exercises the admin directory's active/inactive toggle.
      { name: 'CarePoint Pharmacy', address: '5 Aba Road, Port Harcourt, Rivers', phone: '+2348098765432', email: 'ph@carepoint.example', active: false },
    ])
    .returning();
  const medPlus = insertedPharmacies[0];

  console.log('Seeding promo codes…');
  const insertedPromoCodes = await db
    .insert(s.promoCodes)
    .values([
      { code: 'SAVE20', kind: 'percent', value: 0.2, minSpend: 0, maxRedemptions: null, perUserLimit: 1, active: true },
      { code: 'WELCOME2000', kind: 'flat', value: 2000, minSpend: 10000, maxRedemptions: 50, perUserLimit: 1, active: true },
    ])
    .returning();
  const welcome2000 = insertedPromoCodes.find((p) => p.code === 'WELCOME2000')!;

  console.log('Seeding appointments…');
  const insertedAppointments = await db
    .insert(s.appointments)
    .values([
      // [0] pending_approval — doctor can Accept/Decline.
      { patientId: martin.id, doctorId: amara.id, doctorName: amara.name, specialty: 'Primary Care', date: 'Fri, Jul 24, 2026', time: '9:30 AM', type: 'Video Visit', status: 'pending_approval', fee: amara.fee },
      // [1] pending_payment — patient can pay (a FAILED payment attempt is
      // seeded against this one below, so it also demos "retry after decline").
      { patientId: martin.id, doctorId: chinedu.id, doctorName: chinedu.name, specialty: 'Eye Doctor', date: 'Thu, Jul 23, 2026', time: '4:00 PM', type: 'Clinic Visit', status: 'pending_payment', fee: chinedu.fee, acceptedAt: hoursAgo(3) },
      // [2] upcoming, paid via Flutterwave + promo — also the call-invite demo visit.
      { patientId: martin.id, doctorId: amara.id, doctorName: amara.name, specialty: 'Primary Care', date: 'Mon, Jun 29, 2026', time: '10:00 AM', type: 'Video Visit', status: 'upcoming', fee: amara.fee },
      // [3] upcoming, paid via PayPal (USD conversion).
      { patientId: martin.id, doctorId: chinedu.id, doctorName: chinedu.name, specialty: 'Eye Doctor', date: 'Wed, Jul 2, 2026', time: '2:30 PM', type: 'Clinic Visit', status: 'upcoming', fee: chinedu.fee },
      // [4]/[5] past visits, feed AppointmentsScreen's History tab + reviews.
      { patientId: martin.id, doctorId: funmi.id, doctorName: funmi.name, specialty: 'OBGYN', date: 'May 15, 2026', time: '11:00 AM', type: 'Video Visit', status: 'past', fee: funmi.fee },
      { patientId: martin.id, doctorId: whitfield.id, doctorName: whitfield.name, specialty: 'Cardiology', date: 'Apr 28, 2026', time: '3:00 PM', type: 'Clinic Visit', status: 'past', fee: whitfield.fee },
      // [6] Emeka's request pending, so Dr. Amara's practice queue isn't empty.
      { patientId: emeka.id, doctorId: amara.id, doctorName: amara.name, specialty: 'Primary Care', date: 'Fri, Jul 24, 2026', time: '11:00 AM', type: 'Video Visit', status: 'pending_approval', fee: amara.fee },
      { patientId: emeka.id, doctorId: chinedu.id, doctorName: chinedu.name, specialty: 'Eye Doctor', date: 'Mon, Jul 6, 2026', time: '2:30 PM', type: 'Clinic Visit', status: 'upcoming', fee: chinedu.fee },
      { patientId: ngozi.id, doctorId: funmi.id, doctorName: funmi.name, specialty: 'OBGYN', date: 'Jul 5, 2026', time: '11:00 AM', type: 'Video Visit', status: 'past', fee: funmi.fee },
      // --- New appointment-state scenarios below ---
      // [9] Home Visit type, with an in-home-privileged doctor.
      { patientId: martin.id, doctorId: aisha.id, doctorName: aisha.name, specialty: 'Dermatology', date: 'Sat, Aug 1, 2026', time: '1:00 PM', type: 'Home Visit', status: 'upcoming', fee: aisha.fee },
      // [10] declined — patient sees declineReason.
      { patientId: martin.id, doctorId: amara.id, doctorName: amara.name, specialty: 'Primary Care', date: 'Tue, Jul 15, 2026', time: '9:00 AM', type: 'Video Visit', status: 'declined', fee: amara.fee, declineReason: 'Fully booked that week — please pick another slot.' },
      // [11] cancelled by the patient.
      { patientId: martin.id, doctorId: chinedu.id, doctorName: chinedu.name, specialty: 'Eye Doctor', date: 'Wed, Jul 9, 2026', time: '10:00 AM', type: 'Clinic Visit', status: 'cancelled', fee: chinedu.fee },
      // [12] no_show — doctor marked the patient absent.
      { patientId: emeka.id, doctorId: amara.id, doctorName: amara.name, specialty: 'Primary Care', date: 'Mon, Jul 13, 2026', time: '3:00 PM', type: 'Video Visit', status: 'no_show', fee: amara.fee },
      // [13] checked_in — patient marked themselves present ahead of the visit.
      { patientId: emeka.id, doctorId: amara.id, doctorName: amara.name, specialty: 'Primary Care', date: 'Wed, Jul 30, 2026', time: '9:00 AM', type: 'Video Visit', status: 'checked_in', fee: amara.fee },
      // [14] a paid second-opinion request (BRD 1.4).
      { patientId: martin.id, doctorId: amara.id, doctorName: amara.name, specialty: 'Primary Care', date: 'Fri, Aug 7, 2026', time: '11:00 AM', type: 'Video Visit', status: 'upcoming', fee: amara.fee, reason: 'Second opinion on a cardiology referral from Dr. Whitfield.', isPeerReview: true },
      // [15] a proxy's case-conference request about Martin's dependent.
      { patientId: martin.id, doctorId: amara.id, doctorName: amara.name, specialty: 'Primary Care', date: 'Mon, Aug 10, 2026', time: '4:00 PM', type: 'Video Visit', status: 'upcoming', fee: amara.fee, reason: "Discuss Ada's ongoing asthma care plan.", isCaseConference: true, dependentId: adaDoe.id },
      // [16] booked with the Nurse (Home Visit is her primary modality).
      { patientId: martin.id, doctorId: chiamaka.id, doctorName: chiamaka.name, specialty: 'Nursing', date: 'Thu, Aug 13, 2026', time: '2:00 PM', type: 'Home Visit', status: 'upcoming', fee: chiamaka.fee },
      // [17] booked with the Therapist.
      { patientId: martin.id, doctorId: yusuf.id, doctorName: yusuf.name, specialty: 'Therapy', date: 'Fri, Aug 14, 2026', time: '5:00 PM', type: 'Video Visit', status: 'upcoming', fee: yusuf.fee },
    ])
    .returning();
  const [
    apptPendingApproval, apptPendingPayment, apptUpcomingFlw, apptUpcomingPaypal,
    apptPastObgyn, apptPastCardio, apptEmekaPending, apptEmekaUpcoming, apptNgoziPast,
    apptHomeVisit, apptDeclined, apptCancelled, apptNoShow, apptCheckedIn,
    apptPeerReview, apptCaseConference, apptNurseVisit, apptTherapistVisit,
  ] = insertedAppointments;

  console.log('Seeding payments…');
  const insertedPayments = await db
    .insert(s.payments)
    .values([
      // Succeeded via Flutterwave, with a redeemed flat promo code.
      { appointmentId: apptUpcomingFlw.id, provider: 'flutterwave', amount: 14125, currency: 'NGN', checkoutRef: 'FLW-CHK-SEED-001', status: 'succeeded', consultationFee: 15000, serviceCharge: 0, vat: 1125, discount: 2000, promoCode: 'WELCOME2000', providerCommission: 2625, providerPayout: 12375 },
      // Succeeded via PayPal — settled in USD, breakdown still canonical NGN.
      { appointmentId: apptUpcomingPaypal.id, provider: 'paypal', amount: 13.75, currency: 'USD', checkoutRef: 'PP-ORDER-SEED-001', status: 'succeeded', consultationFee: 22000, serviceCharge: 0, vat: 0, discount: 0, providerCommission: 3850, providerPayout: 18150 },
      // Failed attempt against the still-pending_payment appointment — the
      // appointment correctly stays pending_payment; tests the retry path.
      { appointmentId: apptPendingPayment.id, provider: 'flutterwave', amount: 22000, currency: 'NGN', checkoutRef: 'FLW-CHK-SEED-FAIL', status: 'failed', consultationFee: 22000, serviceCharge: 0, vat: 0, discount: 0 },
    ])
    .returning();
  const [paymentFlw] = insertedPayments;

  console.log('Seeding promo redemption…');
  await db.insert(s.promoRedemptions).values([
    { promoId: welcome2000.id, userId: martin.id, paymentId: paymentFlw.id, discount: 2000 },
  ]);

  console.log('Seeding conversations + messages…');
  const insertedConvos = await db
    .insert(s.conversations)
    .values([
      { patientId: martin.id, doctorId: amara.id, lastMessage: "Thank you, I'll review your information shortly.", unread: 2, updatedAt: daysAgo(0) },
      { patientId: martin.id, doctorId: chinedu.id, lastMessage: 'Your prescription is ready for pickup.', unread: 0, updatedAt: daysAgo(1) },
      { patientId: martin.id, doctorId: whitfield.id, lastMessage: 'Let me know if the symptoms persist.', unread: 0, updatedAt: daysAgo(3) },
      { patientId: martin.id, doctorId: aisha.id, lastMessage: 'See you at your next appointment!', unread: 1, updatedAt: daysAgo(26) },
    ])
    .returning();
  const c1 = insertedConvos[0];
  await db.insert(s.messages).values([
    { conversationId: c1.id, senderId: amaraUser.id, text: 'Hello! How can I help you today?', createdAt: minsAgo(240) },
    { conversationId: c1.id, senderId: martin.id, text: "Hi doctor, I've been having some headaches lately.", createdAt: minsAgo(239) },
    { conversationId: c1.id, senderId: amaraUser.id, text: 'I see. How long have you been experiencing them? Are they accompanied by any other symptoms?', createdAt: minsAgo(238) },
    { conversationId: c1.id, senderId: martin.id, text: 'About a week. I also feel a bit dizzy sometimes.', createdAt: minsAgo(237) },
    // Live end-to-end case for the anti-disintermediation filter
    // (src/lib/contactFilter.ts): the number the patient sent got masked out
    // of `text`; `originalText` keeps the unredacted original for an admin
    // investigating a complaint, never served to either participant.
    { conversationId: c1.id, senderId: martin.id, text: 'Sure — you can reach me directly at [redacted] if that is easier.', originalText: 'Sure — you can reach me directly at 0803-456-7890 if that is easier.', redacted: true, createdAt: minsAgo(236) },
  ]);

  console.log('Seeding notifications…');
  await db.insert(s.notifications).values([
    { userId: martin.id, title: 'Appointment Reminder', body: 'Your appointment with Dr. Amara Okafor is tomorrow at 10:00 AM.', createdAt: hoursAgo(2) },
    { userId: martin.id, title: 'Appointment Confirmed', body: 'Dr. Chinedu Eze confirmed your Jul 2 appointment.', createdAt: hoursAgo(24) },
    { userId: martin.id, title: 'New Message', body: 'You have a new message from Dr. Aisha Bello.', createdAt: hoursAgo(48) },
    { userId: martin.id, title: 'Payment Successful', body: 'Your payment of ₦14,125 for the video visit has been processed.', createdAt: hoursAgo(72) },
  ]);

  console.log('Seeding doctor roster…');
  const insertedRoster = await db.insert(s.rosterPatients).values([
    // Linked to the real Emeka user below (he has an appointment with Amara),
    // demonstrating the roster↔account link: his prescriptions/labs/notes are
    // seeded under his real user id so they show up in his own self-view too.
    // Ngozi and Tunde below share names with real seeded users but have no
    // appointment with Amara, so — correctly — they stay unlinked.
    { doctorId: amara.id, name: 'Emeka Obi', age: 34, gender: 'Male', condition: 'Hypertension', lastVisit: 'Jun 20, 2026', userId: emeka.id },
    { doctorId: amara.id, name: 'Yusuf Ibrahim', age: 28, gender: 'Male', condition: 'First Visit', lastVisit: 'New patient' },
    { doctorId: amara.id, name: 'Alex Stewart', age: 45, gender: 'Male', condition: 'Diabetes Type 2', lastVisit: 'Jun 12, 2026' },
    { doctorId: amara.id, name: 'Augustine Watts', age: 52, gender: 'Female', condition: 'Migraine', lastVisit: 'Jun 5, 2026' },
    { doctorId: amara.id, name: 'Ngozi Nwosu', age: 31, gender: 'Female', condition: 'Pregnancy care', lastVisit: 'May 29, 2026' },
    { doctorId: amara.id, name: 'Tunde Bakare', age: 40, gender: 'Male', condition: 'Annual checkup', lastVisit: 'May 14, 2026' },
  ]).returning();
  const rosterByName = Object.fromEntries(insertedRoster.map((p) => [p.name, p] as const));
  const alexRoster = rosterByName['Alex Stewart'];

  console.log('Seeding prescriptions…');
  await db.insert(s.prescriptions).values([
    // Martin's own record — powers the patient-facing Prescriptions tab
    // (GET /me/prescriptions, keyed by user id).
    { patientId: martin.id, drug: 'Cetirizine', strength: '10 mg', form: 'Tablet', route: 'Oral', frequency: 'Once daily', duration: 'Ongoing', quantity: '30', refills: '2', instructions: 'Take one tablet daily for seasonal allergies.', status: 'active', doctorId: amara.id, doctorName: amara.name, datePrescribed: 'Jul 4, 2026' },
    { patientId: martin.id, drug: 'Omeprazole', strength: '20 mg', form: 'Capsule', route: 'Oral', frequency: 'Once daily', duration: '28 days', quantity: '28', refills: '1', instructions: 'Take 30 minutes before breakfast.', status: 'active', doctorId: amara.id, doctorName: amara.name, datePrescribed: 'Jun 20, 2026' },
    { patientId: martin.id, drug: 'Amoxicillin', strength: '500 mg', form: 'Capsule', route: 'Oral', frequency: 'Three times daily', duration: '7 days', quantity: '21', refills: '0', instructions: 'Completed course for chest infection.', status: 'completed', doctorId: amara.id, doctorName: amara.name, datePrescribed: 'Mar 12, 2026' },
    // Martin's DEPENDENT's prescription — patientId stays the account
    // holder (Martin); dependentId says whose body the drug is actually for.
    { patientId: martin.id, dependentId: adaDoe.id, drug: 'Salbutamol Inhaler', strength: '100 mcg/dose', form: 'Inhaler', route: 'Inhalation', frequency: 'As needed', duration: 'Ongoing', quantity: '1', refills: '3', instructions: '2 puffs for wheeze, max 4x daily.', status: 'active', doctorId: amara.id, doctorName: amara.name, datePrescribed: 'Jul 26, 2026' },
    // Roster-patient records — power the doctor's Prescription History screen
    // (GET /practice/patients/:rosterId/prescriptions, keyed by roster id).
    { patientId: emeka.id, drug: 'Amlodipine', strength: '10 mg', form: 'Tablet', route: 'Oral', frequency: 'Once daily', duration: 'Ongoing', quantity: '30', refills: '3', instructions: 'Take one tablet in the morning with water.', status: 'active', doctorId: amara.id, doctorName: amara.name, datePrescribed: 'Jun 20, 2026' },
    { patientId: emeka.id, drug: 'Hydrochlorothiazide', strength: '25 mg', form: 'Tablet', route: 'Oral', frequency: 'Once daily', duration: '90 days', quantity: '90', refills: '0', instructions: 'Discontinued — switched to amlodipine due to ankle oedema.', status: 'discontinued', doctorId: amara.id, doctorName: amara.name, datePrescribed: 'Feb 14, 2026' },
    { patientId: alexRoster.id, drug: 'Metformin', strength: '1000 mg', form: 'Tablet', route: 'Oral', frequency: 'Twice daily', duration: 'Ongoing', quantity: '60', refills: '5', instructions: 'Take with breakfast and dinner to reduce GI upset.', status: 'active', doctorId: amara.id, doctorName: amara.name, datePrescribed: 'Jun 12, 2026' },
    // --- Pharmacy fulfillment lifecycle (Batch 4) — one row per state ---
    { patientId: martin.id, drug: 'Atorvastatin', strength: '20 mg', form: 'Tablet', route: 'Oral', frequency: 'Once nightly', duration: '90 days', quantity: '90', refills: '2', status: 'active', doctorId: amara.id, doctorName: amara.name, datePrescribed: 'Jul 20, 2026', pharmacyId: medPlus.id, fulfillmentStatus: 'sent', referredAt: daysAgo(2) },
    { patientId: martin.id, drug: 'Vitamin D3', strength: '1000 IU', form: 'Softgel', route: 'Oral', frequency: 'Once daily', duration: 'Ongoing', quantity: '90', refills: '3', status: 'active', doctorId: amara.id, doctorName: amara.name, datePrescribed: 'Jul 18, 2026', pharmacyId: medPlus.id, fulfillmentStatus: 'accepted', referredAt: daysAgo(4) },
    { patientId: martin.id, drug: 'Ibuprofen', strength: '400 mg', form: 'Tablet', route: 'Oral', frequency: 'Every 8 hours as needed', duration: '5 days', quantity: '15', refills: '0', status: 'active', doctorId: chinedu.id, doctorName: chinedu.name, datePrescribed: 'Jul 15, 2026', pharmacyId: medPlus.id, fulfillmentStatus: 'ready', referredAt: daysAgo(6) },
    { patientId: emeka.id, drug: 'Losartan', strength: '50 mg', form: 'Tablet', route: 'Oral', frequency: 'Once daily', duration: 'Ongoing', quantity: '30', refills: '5', status: 'active', doctorId: amara.id, doctorName: amara.name, datePrescribed: 'Jul 10, 2026', pharmacyId: medPlus.id, fulfillmentStatus: 'collected', referredAt: daysAgo(10) },
    { patientId: alexRoster.id, drug: 'Insulin Glargine', strength: '100 units/mL', form: 'Injection pen', route: 'Subcutaneous', frequency: 'Once nightly', duration: '30 days', quantity: '3', refills: '2', status: 'active', doctorId: amara.id, doctorName: amara.name, datePrescribed: 'Jul 8, 2026', pharmacyId: medPlus.id, fulfillmentStatus: 'rejected', fulfillmentNote: 'Out of stock — please try an alternate pharmacy.', referredAt: daysAgo(8) },
  ]);

  console.log('Seeding labs…');
  await db.insert(s.labs).values([
    // Martin's own results — power the patient Account → Labs screen (/me/labs).
    { patientId: martin.id, testName: 'Fasting Blood Glucose', loincCode: '1558-6', specimen: 'Serum', value: '5.2', unit: 'mmol/L', referenceRange: '3.9–5.5', flag: 'normal', status: 'resulted', orderedBy: 'Dr. Amara Okafor', performingLab: 'Lagoon Clinical Labs', collectedDate: 'Jul 8, 2026', resultedDate: 'Jul 9, 2026', notes: 'Within normal limits.' },
    { patientId: martin.id, testName: 'Total Cholesterol', loincCode: '2093-3', specimen: 'Serum', value: '6.1', unit: 'mmol/L', referenceRange: '< 5.2', flag: 'high', status: 'resulted', orderedBy: 'Dr. Amara Okafor', performingLab: 'Lagoon Clinical Labs', collectedDate: 'Jul 8, 2026', resultedDate: 'Jul 9, 2026', notes: 'Borderline high — advise dietary review.' },
    { patientId: martin.id, testName: 'Haemoglobin (CBC)', loincCode: '718-7', specimen: 'Whole blood', value: '13.8', unit: 'g/dL', referenceRange: '13.0–17.0', flag: 'normal', status: 'resulted', orderedBy: 'Dr. Amara Okafor', performingLab: 'Lagoon Clinical Labs', collectedDate: 'Mar 2, 2026', resultedDate: 'Mar 3, 2026' },
    // A pending (not-yet-resulted) order, to test the "ordered"/"collected" states.
    { patientId: martin.id, testName: 'Thyroid Stimulating Hormone', loincCode: '3016-3', specimen: 'Serum', value: '', flag: 'normal', status: 'ordered', orderedBy: 'Dr. Amara Okafor', collectedDate: 'Jul 27, 2026' },
    // Martin's DEPENDENT's result.
    { patientId: martin.id, dependentId: adaDoe.id, testName: 'Peak Expiratory Flow', specimen: 'Breath', value: '210', unit: 'L/min', referenceRange: '> 250 (age-adjusted)', flag: 'low', status: 'resulted', orderedBy: 'Dr. Amara Okafor', performingLab: 'Lagoon Clinical Labs', collectedDate: 'Jul 26, 2026', resultedDate: 'Jul 26, 2026', notes: 'Consistent with mild asthma exacerbation.' },
    // Roster-patient results — power the doctor's PatientProfile → Labs screen.
    { patientId: emeka.id, testName: 'Serum Potassium', loincCode: '2823-3', specimen: 'Serum', value: '5.6', unit: 'mmol/L', referenceRange: '3.5–5.1', flag: 'high', status: 'resulted', orderedBy: 'Dr. Amara Okafor', performingLab: 'St. Nicholas Lab', collectedDate: 'Jun 18, 2026', resultedDate: 'Jun 19, 2026', notes: 'Recheck; review ACE inhibitor dose.' },
    { patientId: alexRoster.id, testName: 'HbA1c', loincCode: '4548-4', specimen: 'Whole blood', value: '8.2', unit: '%', referenceRange: '< 7.0', flag: 'high', status: 'resulted', orderedBy: 'Dr. Amara Okafor', performingLab: 'St. Nicholas Lab', collectedDate: 'Jun 10, 2026', resultedDate: 'Jun 11, 2026', notes: 'Above target — intensify glycaemic control.' },
  ]);

  console.log('Seeding medical notes…');
  const insertedNotes = await db.insert(s.medicalNotes).values([
    {
      patientId: emeka.id, appointmentId: 'seed-visit-1', date: 'Jun 20, 2026', visitType: 'Video Visit',
      doctorId: amara.id, doctorName: amara.name, doctorSpecialty: amara.specialty,
      reason: 'Hypertension follow-up',
      subjective: 'Reports occasional morning headaches. Adherent to medication.',
      objective: 'BP 148/92 mmHg, HR 78 bpm. No peripheral oedema.',
      assessment: 'Essential hypertension',
      primaryDiagnosis: { code: 'I10', description: 'Essential (primary) hypertension', codeSystem: 'icd10cm', status: 'confirmed' },
      secondaryDiagnoses: [{ code: 'E66.9', description: 'Obesity, unspecified', label: 'Obesity (BMI 31)', codeSystem: 'icd10cm', status: 'confirmed' }],
      plan: 'Increase amlodipine to 10 mg daily. Recheck BP in 4 weeks.',
      status: 'final',
      // A worked correction — tests the amendments trail on an immutable
      // final note (corrections are appended, never edited in place).
      amendments: [
        { id: 'seed-amend-1', text: 'Correction: home BP log shows 138/88 average, not the elevated clinic reading — adjusting plan to recheck in 6 weeks instead of 4.', authorId: amaraUser.id, authorName: amara.name, createdAt: daysAgo(1).toISOString() },
      ],
    },
    {
      patientId: alexRoster.id, appointmentId: 'seed-visit-2', date: 'Jun 12, 2026', visitType: 'Clinic Visit',
      doctorId: amara.id, doctorName: amara.name, doctorSpecialty: amara.specialty,
      reason: 'Diabetes review',
      subjective: 'Fatigue in the afternoons. Home glucose 8–10 mmol/L.',
      objective: 'HbA1c 8.2%. Feet: intact sensation.',
      assessment: 'Type 2 diabetes mellitus, suboptimal control',
      primaryDiagnosis: { code: 'E11.65', description: 'Type 2 diabetes mellitus with hyperglycemia', label: 'Type 2 diabetes mellitus, suboptimal control', codeSystem: 'icd10cm', status: 'confirmed' },
      secondaryDiagnoses: [],
      plan: 'Add empagliflozin 10 mg daily. Dietitian referral. Repeat HbA1c in 3 months.',
      status: 'final',
    },
    // A DRAFT note — still editable, tests "Save Draft" / continue-editing
    // and the draft badge in the doctor's note history.
    {
      patientId: alexRoster.id, appointmentId: 'seed-visit-3', date: 'Jul 28, 2026', visitType: 'Video Visit',
      doctorId: amara.id, doctorName: amara.name, doctorSpecialty: amara.specialty,
      reason: 'Follow-up — medication tolerance check',
      subjective: 'Some GI upset since starting metformin, improving.',
      objective: '',
      assessment: '',
      plan: '',
      status: 'draft',
    },
    // Martin's DEPENDENT's note, from the case-conference visit.
    {
      patientId: martin.id, dependentId: adaDoe.id, appointmentId: apptCaseConference.id, date: 'Jul 26, 2026', visitType: 'Video Visit',
      doctorId: amara.id, doctorName: amara.name, doctorSpecialty: amara.specialty,
      reason: "Ada's asthma care plan",
      subjective: 'Wheeze with exertion, 2-3x/week per parent report.',
      objective: 'PEF 210 L/min (reduced for age). Chest clear at rest.',
      assessment: 'Mild persistent asthma',
      primaryDiagnosis: { code: 'J45.909', description: 'Unspecified asthma, uncomplicated', codeSystem: 'icd10cm', status: 'confirmed' },
      secondaryDiagnoses: [],
      plan: 'Start salbutamol PRN. Review technique with spacer. Follow up in 4 weeks.',
      status: 'final',
    },
  ]).returning();
  const emekaHypertensionNote = insertedNotes[0];

  console.log('Seeding patient conditions (problem list)…');
  await db.insert(s.patientConditions).values([
    // Linked to the note that introduced it — active.
    { patientId: emeka.id, code: 'I10', description: 'Essential (primary) hypertension', codeSystem: 'icd10cm', clinicalStatus: 'active', onsetDate: 'Jun 20, 2026', sourceNoteId: emekaHypertensionNote.id, addedBy: amara.id, addedByName: amara.name },
    // Resolved — roster-id patient space, demonstrates the resolved state + resolvedDate.
    { patientId: alexRoster.id, code: 'E11.9', description: 'Type 2 diabetes mellitus without complications', codeSystem: 'icd10cm', clinicalStatus: 'resolved', onsetDate: 'Jan 10, 2025', resolvedDate: 'Jun 1, 2026', addedBy: amara.id, addedByName: amara.name, notes: 'Resolved after sustained lifestyle intervention; continue annual screening.' },
    // Inactive + uncoded (code null is a valid, supported state).
    { patientId: martin.id, description: 'Seasonal allergic rhinitis', clinicalStatus: 'inactive', onsetDate: 'Mar 2024', addedBy: amara.id, addedByName: amara.name, notes: 'Historical — flares each spring, currently quiescent.' },
  ]);

  console.log('Seeding symptom logs…');
  await db.insert(s.symptomLogs).values([
    { userId: martin.id, symptomKey: 'headache', suggestedCode: 'R51.9', severity: 3, startedAt: 'Jul 21, 2026', appointmentId: apptUpcomingFlw.id, notes: 'Comes on in the afternoon, eases with rest.' },
    { userId: martin.id, symptomKey: 'fatigue', suggestedCode: 'R53.83', severity: 2, startedAt: 'Jul 10, 2026', resolvedAt: daysAgo(5) },
  ]);

  console.log('Seeding biometrics…');
  await db.insert(s.biometrics).values([
    { patientId: martin.id, bloodPressure: '118/76', heartRate: '72', temperature: '36.7°C', weight: '78 kg', height: '175 cm', bmi: '25.5', bloodType: 'O+', recordedAt: 'Jul 20, 2026' },
  ]);

  console.log('Seeding documents…');
  await db.insert(s.documents).values([
    // Provider credential — Documents & Certifications (Settings tab).
    { userId: amaraUser.id, name: 'Medical Practice License', category: 'license', fileName: 'amara-license.pdf', mimeType: 'application/pdf', sizeBytes: 245_000, uploadedAt: 'Jun 1, 2026' },
    { userId: amaraUser.id, name: 'Board Certification — Family Medicine', category: 'certification', fileName: 'amara-board-cert.pdf', mimeType: 'application/pdf', sizeBytes: 190_000, uploadedAt: 'Jun 1, 2026' },
    // Patient condition upload, attached to a visit — powers ConditionUploadsScreen
    // and the doctor-side PatientUploadsScreen.
    { userId: martin.id, name: 'Rash on left forearm', category: 'condition', fileName: 'rash-photo.jpg', mimeType: 'image/jpeg', sizeBytes: 180_000, appointmentId: apptUpcomingFlw.id, description: 'Photo taken before the video visit, for reference.', uploadedAt: 'Jun 28, 2026' },
  ]);

  console.log('Seeding call invites (conference guests)…');
  await db.insert(s.callInvites).values([
    // Admitted — the full happy path: invited, knocked, let in by the doctor.
    { appointmentId: apptUpcomingFlw.id, invitedBy: martin.id, inviteeId: ngozi.id, status: 'admitted', knockedAt: hoursAgo(1), admittedAt: hoursAgo(1), admittedBy: amaraUser.id },
    // Knocking — asked to come in, awaiting the other party's admission.
    { appointmentId: apptUpcomingFlw.id, invitedBy: amaraUser.id, inviteeId: chineduUser.id, status: 'knocking', knockedAt: minsAgo(5) },
    // Invited only — no knock yet.
    { appointmentId: apptUpcomingFlw.id, invitedBy: martin.id, inviteeId: emeka.id, status: 'invited' },
    // Declined by the invitee.
    { appointmentId: apptUpcomingFlw.id, invitedBy: martin.id, inviteeId: funke.id, status: 'declined' },
    // Revoked by the inviter before the guest joined.
    { appointmentId: apptUpcomingFlw.id, invitedBy: martin.id, inviteeId: blessing.id, status: 'revoked' },
  ]);

  console.log('Seeding currencies…');
  await db.insert(s.currencies).values([
    { code: 'NGN', symbol: '₦', ngnRate: 1, active: true },
    { code: 'USD', symbol: '$', ngnRate: 1600, active: true },
    { code: 'GBP', symbol: '£', ngnRate: 2000, active: true },
    { code: 'EUR', symbol: '€', ngnRate: 1750, active: true },
  ]);

  console.log('Seeding content blocks…');
  await db.insert(s.contentBlocks).values([
    {
      key: 'about_mission',
      title: 'Our Mission',
      body: 'Eko Telehealth connects patients with licensed, verified doctors for video, clinic, and home visits — bringing quality healthcare within reach, wherever you are.',
    },
    {
      key: 'about_contact',
      title: 'Contact Us',
      body: 'Have a question or need help? Reach our support team at support@ekotelehealth.com, or use "Report a Problem" in Settings to file a trackable request.',
    },
    {
      key: 'terms_of_service',
      title: 'Terms of Service',
      body: 'By using Eko Telehealth, you agree to receive care from licensed providers subject to their own professional obligations, to provide accurate information during registration and consultations, and to use the platform only for its intended purpose of arranging and conducting telehealth visits. Eko Telehealth is a marketplace connecting patients and providers; it does not itself practice medicine. Full terms are available on request from support@ekotelehealth.com.',
    },
    {
      key: 'privacy_policy',
      title: 'Privacy Policy',
      body: 'Eko Telehealth collects the information needed to provide care: your account details, appointment history, and any medical information you or your provider add to your record. This information is shared only with providers you consult and is never sold. You can request a copy or deletion of your data at any time via support@ekotelehealth.com.',
    },
  ]);

  console.log('Seeding platform settings + doctor earnings…');
  await db.insert(s.platformSettings).values({ serviceChargePct: 0, commissionPct: 0.175, vatPct: 0.075 });
  // Amara's fee is ₦15,000; at the default 17.5% commission that's a ₦12,375
  // payout per visit — VAT is patient-borne (added on top, task 0.1.d) so,
  // unlike the old client-side split, it's never withheld here.
  await db.insert(s.earningsLedger).values([
    { doctorId: amara.id, kind: 'earning', title: 'Emeka Obi', date: 'Jul 18, 2026', time: '10:00 AM', amount: 12375, status: 'settled' },
    { doctorId: amara.id, kind: 'earning', title: 'Alex Stewart', date: 'Jul 17, 2026', time: '2:30 PM', amount: 12375, status: 'settled' },
    { doctorId: amara.id, kind: 'withdrawal', title: 'Withdrawal', date: 'Jul 16, 2026', time: '9:15 AM', amount: 25000, status: 'settled' },
    { doctorId: amara.id, kind: 'earning', title: 'Ngozi Nwosu', date: 'Jul 15, 2026', time: '11:00 AM', amount: 12375, status: 'settled' },
    { doctorId: amara.id, kind: 'earning', title: 'Augustine Watts', date: 'Jul 12, 2026', time: '3:00 PM', amount: 12375, status: 'settled' },
    { doctorId: amara.id, kind: 'earning', title: 'Emeka Obi', date: 'Jul 8, 2026', time: '10:30 AM', amount: 12375, status: 'settled' },
  ]);

  console.log('Seeding payout methods + payouts…');
  await db.insert(s.payoutMethods).values([
    { userId: amaraUser.id, rail: 'flutterwave_bank', accountName: 'Amara Okafor', bankCode: '058', bankName: 'Guaranty Trust Bank', accountNumber: '0123456789' },
    { userId: chineduUser.id, rail: 'paypal', accountName: 'Chinedu Eze', paypalEmail: 'c.eze.payouts@example.com' },
  ]);
  const insertedPayouts = await db
    .insert(s.payouts)
    .values([
      // Fully settled.
      { doctorId: amara.id, userId: amaraUser.id, amount: 25000, rail: 'flutterwave_bank', status: 'paid', destinationLabel: 'GTBank ••••6789', reference: 'PAYOUT-SEED-001', providerReference: 'FLW-TRF-SEED-001', sentAmount: 25000, sentCurrency: 'NGN' },
      // Handed to the rail, awaiting its webhook.
      { doctorId: amara.id, userId: amaraUser.id, amount: 12375, rail: 'flutterwave_bank', status: 'processing', destinationLabel: 'GTBank ••••6789', reference: 'PAYOUT-SEED-002', providerReference: 'FLW-TRF-SEED-002' },
      // Rejected by the rail — the linked ledger row (below) returns the money to the balance.
      { doctorId: amara.id, userId: amaraUser.id, amount: 6000, rail: 'flutterwave_bank', status: 'failed', destinationLabel: 'GTBank ••••6789', reference: 'PAYOUT-SEED-003', failureReason: 'Invalid account number — bank rejected transfer' },
      // Just created, not yet handed to the rail.
      { doctorId: chinedu.id, userId: chineduUser.id, amount: 18150, rail: 'paypal', status: 'queued', destinationLabel: 'PayPal ••••payouts@example.com', reference: 'PAYOUT-SEED-004' },
    ])
    .returning();
  const [payoutPaid, payoutProcessing, payoutFailed, payoutQueued] = insertedPayouts;
  await db.insert(s.earningsLedger).values([
    { doctorId: amara.id, kind: 'withdrawal', title: 'Withdrawal', date: 'Jul 22, 2026', time: '9:00 AM', amount: 25000, status: 'settled', payoutId: payoutPaid.id },
    { doctorId: amara.id, kind: 'withdrawal', title: 'Withdrawal', date: 'Jul 24, 2026', time: '9:00 AM', amount: 12375, status: 'pending', payoutId: payoutProcessing.id },
    { doctorId: amara.id, kind: 'withdrawal', title: 'Withdrawal', date: 'Jul 21, 2026', time: '9:00 AM', amount: 6000, status: 'failed', payoutId: payoutFailed.id },
    { doctorId: chinedu.id, kind: 'earning', title: 'Martin Doe', date: 'Jul 2, 2026', time: '2:30 PM', amount: 18150, status: 'settled', appointmentId: apptUpcomingPaypal.id },
    { doctorId: chinedu.id, kind: 'withdrawal', title: 'Withdrawal', date: 'Jul 25, 2026', time: '11:00 AM', amount: 18150, status: 'pending', payoutId: payoutQueued.id },
  ]);

  console.log('Seeding insurance + preferred pharmacy…');
  await db.insert(s.insuranceInfo).values([
    { userId: ngozi.id, provider: 'AXA Mansard Health', memberId: 'AXA-2209981', groupNumber: 'GRP-4471' },
  ]);
  await db.insert(s.pharmacyPreferences).values([
    // In-network (directory) preference.
    { userId: ngozi.id, pharmacyId: medPlus.id },
    // Out-of-network free-text fallback — the directory pharmacy isn't onboarded.
    { userId: martin.id, name: 'Corner Drugs Pharmacy', address: '14 Allen Avenue, Ikeja, Lagos', phone: '+2348031112222' },
  ]);

  console.log('Seeding user settings…');
  await db.insert(s.userSettings).values([
    { userId: martin.id, darkMode: true, smsNotifications: true },
    { userId: ngozi.id, emailNotifications: false, locationAccess: false },
  ]);

  console.log('Seeding admin queues…');
  await db.insert(s.providerApplications).values([
    // Unlinked — back-office/no-account applications, admin reviews from scratch.
    { name: 'Dr. Kelechi Umeh', type: 'Doctor', specialty: 'Pediatrics', location: 'Lekki, Lagos', submittedAt: 'Jul 3, 2026', checkGovId: true, checkEmail: true, checkPhone: true, status: 'pending' },
    { name: 'GreenCross Pharmacy', type: 'Pharmacy', specialty: 'Retail pharmacy · delivery', location: 'Surulere, Lagos', submittedAt: 'Jul 2, 2026', checkGovId: true, checkEmail: true, checkPhone: false, status: 'pending' },
    { name: 'Nurse Adaeze Okoro', type: 'Nurse', specialty: 'Home care', location: 'Enugu', submittedAt: 'Jul 1, 2026', checkGovId: false, checkEmail: true, checkPhone: true, status: 'pending' },
    { name: 'Dr. Priya Nair', type: 'Doctor', specialty: 'Endocrinology (international)', location: 'Dubai, UAE · Remote', submittedAt: 'Jun 30, 2026', checkGovId: true, checkEmail: true, checkPhone: true, status: 'pending' },
    // Linked — self-signed-up provider accounts, so the applicant's own
    // "application under review" / "rejected" screen has something real to show.
    { userId: ifeomaUser.id, name: 'Dr. Ifeoma Chukwu', type: 'Doctor', specialty: 'Pediatrics', location: 'Enugu', submittedAt: 'Jul 25, 2026', checkGovId: true, checkEmail: true, checkPhone: false, status: 'pending' },
    { userId: segunUser.id, name: 'Segun Adekunle', type: 'Therapist', specialty: 'Clinical Psychology', location: 'Ibadan, Oyo', submittedAt: 'Jul 20, 2026', checkGovId: false, checkEmail: true, checkPhone: true, status: 'rejected' },
  ]);
  await db.insert(s.reviews).values([
    { author: 'Martin D.', subject: 'Dr. Amara Okafor', direction: 'patient→provider', rating: 5, text: 'Very attentive and explained everything clearly. The video visit saved me a full day of travel.', submittedAt: 'Jul 4, 2026', status: 'pending' },
    { author: 'Dr. Chinedu Eze', subject: 'Yusuf I.', direction: 'provider→patient', rating: 4, text: 'Punctual and provided complete history ahead of the consultation.', submittedAt: 'Jul 3, 2026', status: 'pending' },
    // The number here is deliberately real-shaped: this row is the live
    // end-to-end case for the anti-disintermediation filter
    // (src/lib/contactFilter.ts), so it has to be something the filter catches.
    { author: 'Ngozi N.', subject: 'Dr. James Whitfield', direction: 'patient→provider', rating: 2, text: 'Call started 25 minutes late and was cut short. Contact me at 0803-456-7890 to discuss.', submittedAt: 'Jul 2, 2026', status: 'pending' },
    // Published patient→provider reviews for the seeded live doctor, so the
    // App Store-style reviews page has real data (average + distribution).
    { author: 'Alex F.', subject: 'Dr. Amara Okafor MD', direction: 'patient→provider', rating: 5, title: 'So many words, so little time', text: 'Excellent doctor! Very thorough and caring. Took the time to answer every one of my questions and never made me feel rushed. The follow-up notes were detailed and easy to understand.', verified: true, commentsCount: 100, submittedAt: 'Apr 16, 2026', status: 'published' },
    { author: 'Alex S.', subject: 'Dr. Amara Okafor MD', direction: 'patient→provider', rating: 5, title: 'Excellent work', text: 'Great experience overall. Short wait time and the video call was crystal clear. Prescriptions were sent to my pharmacy within the hour.', verified: true, commentsCount: 10, submittedAt: 'Jan 28, 2026', status: 'published' },
    { author: 'Sam S.', subject: 'Dr. Amara Okafor MD', direction: 'patient→provider', rating: 5, title: 'So many words', text: 'Highly recommend! Very knowledgeable and professional. Explained my diagnosis clearly and laid out every option before we decided on a plan together.', verified: true, commentsCount: 80, submittedAt: 'Jan 16, 2026', status: 'published' },
    { author: 'Ada O.', subject: 'Dr. Amara Okafor MD', direction: 'patient→provider', rating: 4, title: 'Really helpful', text: 'Solid consultation and genuinely helpful advice. Knocked a star off only because the app kept me waiting a couple of minutes past my slot.', verified: true, commentsCount: 4, submittedAt: 'Dec 30, 2025', status: 'published' },
    { author: 'Tunde A.', subject: 'Dr. Amara Okafor MD', direction: 'patient→provider', rating: 4, title: 'Would book again', text: 'Professional and friendly. Answered my follow-up message the same day.', verified: true, commentsCount: 2, submittedAt: 'Dec 12, 2025', status: 'published' },
    { author: 'Ngozi E.', subject: 'Dr. Amara Okafor MD', direction: 'patient→provider', rating: 3, title: 'Decent but rushed', text: 'The advice was fine but the call felt a little rushed towards the end.', verified: false, commentsCount: 1, submittedAt: 'Nov 20, 2025', status: 'published' },
    // Removed — an admin moderated this one out; tests the "removed" state.
    { author: 'Anonymous P.', subject: 'Dr. Chinedu Eze MD', direction: 'patient→provider', rating: 1, title: 'Unprofessional', text: 'Contains content that was removed for violating community guidelines during moderation.', submittedAt: 'Jun 15, 2026', status: 'removed' },
  ]);

  console.log('Seeding complaints…');
  await db.insert(s.complaints).values([
    {
      userId: martin.id,
      authorName: `${martin.firstName} ${martin.lastName}`,
      accountType: 'Patient',
      category: 'billing',
      subject: 'Charged twice for the same visit',
      description: 'I was charged twice on my card for my July 18 video visit with Dr. Okafor. Please refund the duplicate charge.',
      submittedAt: 'Jul 19, 2026',
      status: 'pending',
    },
    {
      userId: martin.id,
      authorName: `${martin.firstName} ${martin.lastName}`,
      accountType: 'Patient',
      category: 'technical',
      subject: 'Video call kept freezing',
      description: 'The video kept freezing every couple of minutes during my consultation and we had to finish over audio only.',
      submittedAt: 'Jul 10, 2026',
      status: 'resolved',
      resolutionNote: 'Traced to a CDN region issue on our video provider\'s side, resolved as of Jul 12. Sorry for the disruption — let us know if it happens again.',
      resolvedAt: new Date('2026-07-12T15:00:00Z'),
    },
    {
      userId: ngozi.id,
      authorName: `${ngozi.firstName} ${ngozi.lastName}`,
      accountType: 'Patient',
      category: 'provider',
      subject: 'Doctor arrived 20 minutes late',
      description: 'Dr. Whitfield joined the call 20 minutes after the scheduled time with no notice.',
      submittedAt: 'Jul 3, 2026',
      status: 'dismissed',
      resolutionNote: 'Reviewed the call log — the visit started within the platform\'s grace window and ran its full scheduled duration. No action needed, but thanks for flagging.',
      resolvedAt: new Date('2026-07-05T10:00:00Z'),
    },
  ]);

  // A worked support thread on the open billing report, so the conversation
  // view has something real to render. The unread counter is left on the admin
  // side: the patient's last message is the one waiting for a reply.
  const [billingReport] = await db
    .select()
    .from(s.complaints)
    .where(eq(s.complaints.subject, 'Charged twice for the same visit'));
  if (billingReport) {
    console.log('Seeding support thread…');
    await db.insert(s.supportMessages).values([
      {
        complaintId: billingReport.id,
        authorId: adminUser.id,
        authorRole: 'admin',
        authorName: `${adminUser.firstName} ${adminUser.lastName}`,
        body: 'Thanks for flagging this — I can see two authorisations against your card for Jul 18. Checking with our payment provider now.',
        createdAt: new Date('2026-07-19T14:10:00Z'),
      },
      {
        complaintId: billingReport.id,
        authorId: martin.id,
        authorRole: 'user',
        authorName: `${martin.firstName} ${martin.lastName}`,
        body: 'Thank you. Only one visit actually happened, so the second one should not be there.',
        createdAt: new Date('2026-07-19T15:02:00Z'),
      },
    ]);
    await db
      .update(s.complaints)
      .set({ lastMessageAt: new Date('2026-07-19T15:02:00Z'), unreadForAdmin: 1 })
      .where(eq(s.complaints.id, billingReport.id));
  }

  console.log('Seeding verification codes + a pending signup…');
  await db.insert(s.verificationCodes).values([
    // A ready-to-use password-reset code for Martin (email channel) — lets
    // QA drive ForgotPassword → ChangePassword end to end without real email.
    { destination: 'martin@ekotelehealth.com', channel: 'email', code: '111111', expiresAt: daysFromNow(1) },
    // The code that will verify the pending signup below.
    { destination: 'pending.signup@ekotelehealth.com', channel: 'email', code: '222222', expiresAt: daysFromNow(1) },
    // SMS OTP for Martin's phone (e.g. to test VerifyMobileScreen / SMS reset).
    { destination: '2348012345678', channel: 'sms', code: '333333', expiresAt: daysFromNow(1) },
  ]);
  await db.insert(s.pendingSignups).values([
    // A signup that hasn't completed email verification yet — `users` has NO
    // row for this person (see schema.ts's pendingSignups doc comment); enter
    // this email + password Password123! on Login to see the "verify your
    // email" bounce, or use code 222222 above to complete VerifyEmailScreen.
    { email: 'pending.signup@ekotelehealth.com', firstName: 'Testy', lastName: 'Signup', phone: '2348099998888', passwordHash, accountType: 'Patient' },
  ]);

  console.log('\nSeed complete. Demo logins (password: Password123!):');
  console.log('  Patient           martin@ekotelehealth.com          (golden path: every appointment/payment/health-record state)');
  console.log('  Doctor            a.okafor@ekotelehealth.com        (golden path: roster, notes, prescriptions, earnings, payouts)');
  console.log('  Admin             admin@ekotelehealth.com           (moderation, applications, pharmacies, content)');
  console.log('  Patient           ngozi.n@gmail.com                 (insurance, in-network pharmacy, gov-id pending)');
  console.log('  Doctor            c.eze@ekotelehealth.com           (PayPal payout rail)');
  console.log('  Patient (suspend) tunde.b@yahoo.com                 (suspended login)');
  console.log('  Patient           emeka.obi@gmail.com                (roster↔account link demo)');
  console.log('  Nurse             nurse.chiamaka@ekotelehealth.com  (approved provider, Home Visit)');
  console.log('  Therapist         therapist.yusuf@ekotelehealth.com (approved provider)');
  console.log('  Provider (pending) dr.ifeoma@ekotelehealth.com      (application under review)');
  console.log('  Provider (rejected) therapist.segun@ekotelehealth.com (application rejected)');
  console.log('  Patient (2FA)     funke.adisa@gmail.com             (login 2FA challenge)');
  console.log('  Patient (gov-id)  blessing.eze@gmail.com            (gov-id rejected)');
  console.log('  Patient (phone)   ifeanyi.c@gmail.com               (phone unverified)');
  console.log('  Pending signup    pending.signup@ekotelehealth.com  (code 222222 — not a real account yet)');
  console.log('See the credentials spreadsheet for the full per-account test matrix.');
}

seed()
  .then(() => closeDb())
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error('Seed failed:', err instanceof Error ? err.message : err);
    await closeDb().catch(() => {});
    process.exit(1);
  });
