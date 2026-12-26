/**
 * merge-i18n.cjs — one-shot: add the app's real nav/auth/common keys to the
 * four locale catalogs. Existing keys are preserved; new keys are added.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DIR = path.resolve(__dirname, '../../backend/src/i18n');

const ADD = {
  en: {
    nav: {
      users: 'Users', moneyUsage: 'Money & usage', facultyPayroll: 'Faculty payroll',
      aiControls: 'AI controls', demoRequests: 'Demo Requests', recordings: 'Recordings',
      reportCards: 'Report Cards', cohortChats: 'Cohort Chats', doubts: 'Doubts',
      commsStudio: 'Comms studio', scheduling: 'Scheduling', invoices: 'Invoices',
      payrollRuns: 'Payroll runs', ncrfCredits: 'NCRF credits', videoDrm: 'Video DRM',
      proctor: 'Proctor', waSender: 'WA sender', visaCases: 'Visa cases',
      myBatches: 'My Batches', myStudents: 'My Students', liveClasses: 'Live Classes',
      studyMaterials: 'Study Materials', h5pContent: 'H5P Content', tests: 'Tests',
      examSimulator: 'Exam simulator', home: 'Home', myChildren: 'My children',
      feePayments: 'Fee payments', myCourses: 'My Courses',
      interactiveLearning: 'Interactive Learning', certificates: 'Certificates',
      gamification: 'Gamification', community: 'Community', progressPath: 'Progress path',
      pronunciation: 'Pronunciation', myPayments: 'My Payments', mySubscription: 'My subscription',
      groupOverview: 'Overview', groupManage: 'Manage', groupContent: 'Content',
      groupGrowth: 'Growth', groupOperations: 'Operations', groupPlatform: 'Platform',
      groupTeaching: 'Teaching', groupCommunication: 'Communication', groupChildren: 'Children',
      groupLearning: 'Learning', groupBilling: 'Billing',
    },
    common: { language: 'Language', signOut: 'Sign out', profile: 'Profile', settings: 'Settings' },
  },
  es: {
    nav: {
      users: 'Usuarios', moneyUsage: 'Dinero y uso', facultyPayroll: 'Nóminas docentes',
      aiControls: 'Controles de IA', demoRequests: 'Solicitudes de demo', recordings: 'Grabaciones',
      reportCards: 'Boletines', cohortChats: 'Chats de grupo', doubts: 'Dudas',
      commsStudio: 'Estudio de comunicación', scheduling: 'Horarios', invoices: 'Facturas',
      payrollRuns: 'Nóminas', ncrfCredits: 'Créditos NCRF', videoDrm: 'DRM de vídeo',
      proctor: 'Supervisión', waSender: 'Envío WhatsApp', visaCases: 'Casos de visa',
      myBatches: 'Mis grupos', myStudents: 'Mis estudiantes', liveClasses: 'Clases en vivo',
      studyMaterials: 'Materiales', h5pContent: 'Contenido H5P', tests: 'Exámenes',
      examSimulator: 'Simulador de examen', home: 'Inicio', myChildren: 'Mis hijos',
      feePayments: 'Pagos de cuotas', myCourses: 'Mis cursos',
      interactiveLearning: 'Aprendizaje interactivo', certificates: 'Certificados',
      gamification: 'Gamificación', community: 'Comunidad', progressPath: 'Ruta de progreso',
      pronunciation: 'Pronunciación', myPayments: 'Mis pagos', mySubscription: 'Mi suscripción',
      groupOverview: 'Resumen', groupManage: 'Gestión', groupContent: 'Contenido',
      groupGrowth: 'Crecimiento', groupOperations: 'Operaciones', groupPlatform: 'Plataforma',
      groupTeaching: 'Enseñanza', groupCommunication: 'Comunicación', groupChildren: 'Hijos',
      groupLearning: 'Aprendizaje', groupBilling: 'Facturación',
    },
    common: { language: 'Idioma', signOut: 'Cerrar sesión', profile: 'Perfil', settings: 'Ajustes' },
  },
  fr: {
    nav: {
      users: 'Utilisateurs', moneyUsage: 'Argent et usage', facultyPayroll: 'Paie enseignants',
      aiControls: 'Contrôles IA', demoRequests: 'Demandes de démo', recordings: 'Enregistrements',
      reportCards: 'Bulletins', cohortChats: 'Discussions de groupe', doubts: 'Questions',
      commsStudio: 'Studio communication', scheduling: 'Planification', invoices: 'Factures',
      payrollRuns: 'Paies', ncrfCredits: 'Crédits NCRF', videoDrm: 'DRM vidéo',
      proctor: 'Surveillance', waSender: 'Envoi WhatsApp', visaCases: 'Dossiers de visa',
      myBatches: 'Mes groupes', myStudents: 'Mes élèves', liveClasses: 'Cours en direct',
      studyMaterials: 'Supports', h5pContent: 'Contenu H5P', tests: 'Tests',
      examSimulator: "Simulateur d'examen", home: 'Accueil', myChildren: 'Mes enfants',
      feePayments: 'Paiements de frais', myCourses: 'Mes cours',
      interactiveLearning: 'Apprentissage interactif', certificates: 'Certificats',
      gamification: 'Gamification', community: 'Communauté', progressPath: 'Parcours',
      pronunciation: 'Prononciation', myPayments: 'Mes paiements', mySubscription: 'Mon abonnement',
      groupOverview: 'Aperçu', groupManage: 'Gestion', groupContent: 'Contenu',
      groupGrowth: 'Croissance', groupOperations: 'Opérations', groupPlatform: 'Plateforme',
      groupTeaching: 'Enseignement', groupCommunication: 'Communication', groupChildren: 'Enfants',
      groupLearning: 'Apprentissage', groupBilling: 'Facturation',
    },
    common: { language: 'Langue', signOut: 'Déconnexion', profile: 'Profil', settings: 'Paramètres' },
  },
  de: {
    nav: {
      users: 'Benutzer', moneyUsage: 'Geld & Nutzung', facultyPayroll: 'Gehälter',
      aiControls: 'KI-Steuerung', demoRequests: 'Demo-Anfragen', recordings: 'Aufzeichnungen',
      reportCards: 'Zeugnisse', cohortChats: 'Gruppenchats', doubts: 'Fragen',
      commsStudio: 'Kommunikationsstudio', scheduling: 'Zeitplan', invoices: 'Rechnungen',
      payrollRuns: 'Abrechnungen', ncrfCredits: 'NCRF-Credits', videoDrm: 'Video-DRM',
      proctor: 'Aufsicht', waSender: 'WhatsApp-Versand', visaCases: 'Visumsfälle',
      myBatches: 'Meine Gruppen', myStudents: 'Meine Schüler', liveClasses: 'Live-Unterricht',
      studyMaterials: 'Materialien', h5pContent: 'H5P-Inhalte', tests: 'Tests',
      examSimulator: 'Prüfungssimulator', home: 'Start', myChildren: 'Meine Kinder',
      feePayments: 'Gebühren', myCourses: 'Meine Kurse',
      interactiveLearning: 'Interaktives Lernen', certificates: 'Zertifikate',
      gamification: 'Gamifizierung', community: 'Community', progressPath: 'Fortschritt',
      pronunciation: 'Aussprache', myPayments: 'Meine Zahlungen', mySubscription: 'Mein Abo',
      groupOverview: 'Übersicht', groupManage: 'Verwaltung', groupContent: 'Inhalte',
      groupGrowth: 'Wachstum', groupOperations: 'Betrieb', groupPlatform: 'Plattform',
      groupTeaching: 'Unterricht', groupCommunication: 'Kommunikation', groupChildren: 'Kinder',
      groupLearning: 'Lernen', groupBilling: 'Abrechnung',
    },
    common: { language: 'Sprache', signOut: 'Abmelden', profile: 'Profil', settings: 'Einstellungen' },
  },
};

for (const [locale, add] of Object.entries(ADD)) {
  const file = path.join(DIR, `${locale}.json`);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  let added = 0;
  for (const [ns, keys] of Object.entries(add)) {
    data[ns] = data[ns] || {};
    for (const [k, v] of Object.entries(keys)) {
      if (!(k in data[ns])) {
        data[ns][k] = v;
        added++;
      }
    }
  }
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  console.log(`${locale}: +${added} keys (nav=${Object.keys(data.nav).length}, common=${Object.keys(data.common || {}).length})`);
}
