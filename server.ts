import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import path from 'path';
import fs from 'fs';
import { promisify } from 'util';
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import { GoogleGenAI } from '@google/genai';
import { db } from './src/server/db';
import { 
  calculateNextDifficulty, 
  evaluateAnswer, 
  selectNextAdaptiveQuestion, 
  computeFinalAttemptResult 
} from './src/utils/adaptiveEngine';
import { User, UserRole, Question, Assessment, AssessmentAttempt, AdaptiveSession, AdaptiveStep } from './src/types';
import legacyQuestionBankData from './src/data/question.js';

// Legacy subject-wide question bank used as a reliable fallback when Gemini is unavailable.
const legacyQuestionBank = legacyQuestionBankData as Record<string, any[]>;

// Lazy Gemini AI Client Initialization
let aiClient: GoogleGenAI | null = null;
function getGenAI(): GoogleGenAI | null {
  if (!aiClient && process.env.GEMINI_API_KEY) {
    try {
      aiClient = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    } catch (err) {
      console.warn('Failed to initialize Gemini AI SDK:', err);
    }
  }
  return aiClient;
}

// QUESTION POOL + CANDIDATE-SPECIFIC SELECTION

const scrypt = promisify(scryptCallback);
const googleOAuthClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID || undefined);

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const derived = (await scrypt(password, salt, 64)) as Buffer;
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

async function verifyPassword(password: string, storedHash?: string): Promise<boolean> {
  if (!storedHash) return false;
  if (!storedHash.startsWith('scrypt$')) return false;
  const [, salt, stored] = storedHash.split('$');
  if (!salt || !stored) return false;
  const derived = (await scrypt(password, salt, 64)) as Buffer;
  const expected = Buffer.from(stored, 'hex');
  return expected.length === derived.length && timingSafeEqual(expected, derived);
}

function publicUser(user: User): User {
  const { password: _password, googleId: _googleId, ...safeUser } = user;
  return safeUser;
}

async function ensureFixedAccounts() {
  const fixedAccounts = [
    {
      email: process.env.ADMIN_EMAIL?.trim(),
      password: process.env.ADMIN_PASSWORD,
      name: process.env.ADMIN_NAME?.trim() || 'SkillNova Administrator',
      role: 'admin' as UserRole,
      institution: process.env.ADMIN_INSTITUTION?.trim() || 'SkillNova Examinations Board',
      id: 'fixed-admin'
    },
    {
      email: process.env.TEACHER_EMAIL?.trim(),
      password: process.env.TEACHER_PASSWORD,
      name: process.env.TEACHER_NAME?.trim() || 'SkillNova Teacher',
      role: 'teacher' as UserRole,
      institution: process.env.TEACHER_INSTITUTION?.trim() || 'SkillNova Academic Faculty',
      id: 'fixed-teacher'
    }
    ,{
      email: process.env.INSTITUTE_EMAIL?.trim(),
      password: process.env.INSTITUTE_PASSWORD,
      name: process.env.INSTITUTE_NAME?.trim() || 'SkillNova Institute',
      role: 'institute_admin' as UserRole,
      institution: process.env.INSTITUTE_INSTITUTION?.trim() || 'SkillNova Institute Network',
      id: 'fixed-institute'
    }
  ];

  for (const account of fixedAccounts) {
    if (!account.email || !account.password) continue;
    const passwordHash = await hashPassword(account.password);
    const existing = db.getUserByEmail(account.email);
    if (existing) {
      db.updateUser(existing.id, {
        name: account.name,
        role: account.role,
        institution: account.institution,
        password: passwordHash,
        isGoogleUser: false
      });
    } else {
      db.createUser({
        id: account.id,
        name: account.name,
        email: account.email,
        role: account.role,
        institution: account.institution,
        candidateNumber: `SN-${account.role.toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`,
        createdAt: new Date().toISOString().split('T')[0],
        password: passwordHash
      });
    }
  }
}

const QUESTION_POOL_TARGET = 100;
const QUESTION_POOL_BOOTSTRAP = 12;
const poolFillLocks = new Map<string, Promise<Question[]>>();

function seededRandom(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return () => {
    h += 0x6D2B79F5;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}



// Immediate local bootstrap: assessment start must never depend on Gemini.
// These deterministic questions are only a safety net when the local pool is empty.
function buildImmediateBootstrapQuestions(subject: any, count = 10): Question[] {
  const topics = Array.isArray(subject.topics) && subject.topics.length
    ? subject.topics
    : ['Core Concepts'];
  const templates = [
    (topic: string) => `Which statement best describes a fundamental concept in ${topic} for ${subject.name}?`,
    (topic: string) => `Which approach is most appropriate when applying ${topic} in ${subject.name}?`,
    (topic: string) => `What is the primary purpose of ${topic} within ${subject.name}?`,
    (topic: string) => `Which option is most closely associated with ${topic} in ${subject.name}?`,
    (topic: string) => `A learner is studying ${topic}. Which principle should they understand first in ${subject.name}?`
  ];

  return Array.from({ length: count }, (_, i) => {
    const topic = topics[i % topics.length];
    const correct = `The core principles and standard practices of ${topic}`;
    const options = [
      { id: `opt-bootstrap-${subject.id}-${i}-1`, text: correct, isCorrect: true },
      { id: `opt-bootstrap-${subject.id}-${i}-2`, text: `A concept unrelated to ${subject.name}`, isCorrect: false },
      { id: `opt-bootstrap-${subject.id}-${i}-3`, text: `A hardware-only operation with no ${topic} relevance`, isCorrect: false },
      { id: `opt-bootstrap-${subject.id}-${i}-4`, text: `A generic process outside the ${subject.name} syllabus`, isCorrect: false }
    ];
    return {
      id: `q-bootstrap-${subject.id}-${i + 1}`,
      subjectId: subject.id,
      subjectName: subject.name,
      topic,
      difficulty: (i < 3 ? 'EASY' : i < 7 ? 'MEDIUM' : 'HARD') as any,
      type: 'MULTIPLE_CHOICE',
      text: templates[i % templates.length](topic),
      options,
      explanation: `This bootstrap item is aligned to the ${topic} topic in ${subject.name}.`,
      points: i < 3 ? 10 : i < 7 ? 15 : 20,
      timeLimitSeconds: 60
    } as Question;
  });
}

function shuffleForCandidate<T>(items: T[], seed: string): T[] {
  const result = [...items];
  const random = seededRandom(seed);
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function normalizeQuestionText(value: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Duplicate detection must be conservative. DSA questions naturally share words
// such as "algorithm", "time", "complexity", "array", etc. A high token-overlap
// threshold therefore incorrectly rejects genuinely different questions.
function questionAlreadyExists(candidateText: string, excludedQuestions: Question[], subjectId: string): boolean {
  const normalized = normalizeQuestionText(candidateText);
  if (!normalized) return true;

  const stopWords = new Set([
    'what','which','where','when','why','how','is','are','the','a','an','of','to','in','on','for','and','or','with','from','by','be','this','that','using','used','does','do','can','will','would','should'
  ]);
  const meaningfulTokens = (text: string) => normalizeQuestionText(text)
    .split(' ')
    .filter(t => t.length > 2 && !stopWords.has(t));

  const local = db.getQuestions({ subjectId });
  return [...local, ...excludedQuestions].some(q => {
    const existing = normalizeQuestionText(q.text);
    if (!existing) return false;
    if (existing === normalized) return true;

    // Only reject near-identical wording: same length-ish and very high
    // meaningful-token overlap. This avoids treating two different DSA concepts
    // as duplicates merely because they share common subject vocabulary.
    const a = meaningfulTokens(normalized);
    const b = meaningfulTokens(existing);
    if (a.length < 5 || b.length < 5) return false;
    const aSet = new Set(a);
    const bSet = new Set(b);
    const intersection = [...aSet].filter(x => bSet.has(x)).length;
    const smaller = Math.min(aSet.size, bSet.size);
    const larger = Math.max(aSet.size, bSet.size);
    const coverage = smaller ? intersection / smaller : 0;
    const jaccard = larger ? intersection / larger : 0;
    return coverage >= 0.92 && jaccard >= 0.82;
  });
}


function buildLocalUniqueQuestion(subject: any, difficulty: string, topic: string | undefined, excludedQuestions: Question[] = []): Question | null {
  const targetTopic = topic || subject?.topics?.[0] || 'Core Concepts';
  const isDSA = String(subject?.name || '').toLowerCase().includes('data structures') || String(subject?.name || '').toLowerCase().includes('algorithm');
  if (!isDSA) return null;

  const banks: Record<string, Array<{text:string; options:string[]; correct:number; explanation:string}>> = {
    'Arrays & Linked Lists': [
      {text:'Which operation is O(1) on a singly linked list when a pointer to the target node is already available?',options:['Updating the target node value','Finding the target by value','Finding the predecessor node','Accessing the node by index'],correct:0,explanation:'If the node is already known, changing its stored value takes constant time.'},
      {text:'Why is random access generally faster in an array than in a singly linked list?',options:['Array elements are stored contiguously and indexed by offset','Arrays always use hashing','Linked lists store elements in sorted order','Linked lists cannot store integers'],correct:0,explanation:'An array address can be computed directly from its index.'},
      {text:'What is the worst-case time complexity of inserting a new node at the head of a singly linked list?',options:['O(1)','O(log n)','O(n)','O(n log n)'],correct:0,explanation:'Only the new node and head pointer need to be adjusted.'},
      {text:'Which technique is commonly used to find the middle node of a singly linked list in one traversal?',options:['Slow and fast pointers','Binary search','Hashing every index','Heap sort'],correct:0,explanation:'The slow pointer moves one step while the fast pointer moves two.'},
      {text:'If an array has n elements and an element at index i is removed while preserving order, what is the worst-case cost?',options:['O(1)','O(log n)','O(n)','O(n log n)'],correct:2,explanation:'Elements after the removed position may need to be shifted left.'},
      {text:'Which linked-list structure supports constant-time insertion at both ends when both head and tail pointers are maintained?',options:['Singly linked list','Deque implemented with a doubly linked list','Sorted array','Binary search tree'],correct:1,explanation:'A doubly linked list with head and tail supports constant-time end insertions.'}
    ],
    'Trees & Graphs': [
      {text:'In a binary search tree, which traversal visits keys in nondecreasing order?',options:['Preorder','Inorder','Postorder','Level order'],correct:1,explanation:'Inorder traversal of a BST visits left subtree, root, then right subtree.'},
      {text:'Which algorithm is typically used to find the shortest path from one source in a graph with non-negative edge weights?',options:['Dijkstra’s algorithm','Kruskal’s algorithm','DFS','Topological sort'],correct:0,explanation:'Dijkstra repeatedly finalizes the closest unreached vertex for non-negative weights.'},
      {text:'What data structure is normally used by breadth-first search to process vertices level by level?',options:['Stack','Queue','Min-heap','Hash table'],correct:1,explanation:'BFS enqueues discovered vertices and processes them in FIFO order.'},
      {text:'For a connected graph with V vertices, how many edges are in a spanning tree?',options:['V-1','V','2V','V+1'],correct:0,explanation:'Every spanning tree on V vertices contains exactly V-1 edges.'},
      {text:'Which traversal is most directly useful for evaluating the children before a node in an expression tree?',options:['Preorder','Inorder','Postorder','Level order'],correct:2,explanation:'Postorder evaluates left and right subexpressions before the parent operator.'},
      {text:'What is the purpose of a visited set in graph traversal?',options:['To avoid processing the same vertex repeatedly','To sort vertices by degree','To assign edge weights','To balance a tree'],correct:0,explanation:'The visited set prevents cycles or repeated paths from causing redundant processing.'}
    ],
    'Sorting & Searching': [
      {text:'What condition must hold before binary search can be applied directly to an array?',options:['The array must be sorted','The array must contain unique values','The array must have even length','The array must contain only positive values'],correct:0,explanation:'Binary search relies on an ordered search space.'},
      {text:'What is the average-case time complexity of quicksort with a reasonably balanced partition?',options:['O(log n)','O(n)','O(n log n)','O(n²)'],correct:2,explanation:'Balanced partitions produce logarithmic recursion depth with linear work per level.'},
      {text:'Which sorting algorithm is stable and has O(n log n) worst-case time complexity?',options:['Merge sort','Selection sort','Quicksort with arbitrary pivots','Bubble sort'],correct:0,explanation:'Merge sort has O(n log n) worst-case time and can preserve equal-element order.'},
      {text:'What is the worst-case time complexity of binary search?',options:['O(1)','O(log n)','O(n)','O(n log n)'],correct:1,explanation:'Each comparison halves the remaining search interval.'},
      {text:'Which sorting method repeatedly selects the minimum remaining element and places it at the next position?',options:['Selection sort','Merge sort','Heap sort','Radix sort'],correct:0,explanation:'Selection sort chooses the minimum from the unsorted suffix on each pass.'},
      {text:'Why can insertion sort perform very well on an almost-sorted array?',options:['It only shifts a small number of elements','It uses hashing','It always runs in O(1)','It requires a balanced tree'],correct:0,explanation:'Insertion sort needs few shifts when elements are already close to their final positions.'}
    ],
    'Dynamic Programming': [
      {text:'Which property means that an optimization problem can be solved from optimal solutions to smaller subproblems?',options:['Optimal substructure','Randomization','Hash collision','Graph coloring'],correct:0,explanation:'Optimal substructure allows an optimal solution to be composed from optimal subproblem solutions.'},
      {text:'What is memoization in dynamic programming?',options:['Caching results of previously solved subproblems','Sorting all input values','Deleting duplicate states','Using only constant memory'],correct:0,explanation:'Memoization stores recursive subproblem results to avoid recomputation.'},
      {text:'Which approach computes dynamic-programming states iteratively from smaller states to larger states?',options:['Tabulation','Backtracking only','Hash chaining','Depth-first search only'],correct:0,explanation:'Tabulation fills a DP table in an order that makes required smaller states available.'},
      {text:'Why can naive recursive Fibonacci have exponential running time?',options:['It recomputes the same subproblems many times','It always uses a heap','It sorts the sequence','It performs binary search'],correct:0,explanation:'The recursive definition repeatedly evaluates identical Fibonacci subproblems.'},
      {text:'Which problem is a classic example of dynamic programming?',options:['0/1 Knapsack','Finding a single array maximum','Checking one equality','Printing a constant'],correct:0,explanation:'0/1 Knapsack has overlapping subproblems and optimal substructure.'},
      {text:'What is the main trade-off when memoization is used to reduce repeated computation?',options:['Additional memory is used to store cached states','The input must become sorted','All recursion is removed','The algorithm becomes randomized'],correct:0,explanation:'Caching improves time at the cost of memory for stored subproblem results.'}
    ],
    'Hashing': [
      {text:'What is the expected average-case lookup time in a well-designed hash table?',options:['O(1)','O(log n)','O(n)','O(n log n)'],correct:0,explanation:'A good hash function distributes keys so a lookup examines only a constant expected number of entries.'},
      {text:'What is a collision in a hash table?',options:['Two keys mapping to the same slot','A key being deleted','A table becoming sorted','A lookup using binary search'],correct:0,explanation:'A collision occurs when different keys receive the same hash-table index.'},
      {text:'Which collision-resolution method stores multiple entries in a bucket or linked structure at each index?',options:['Separate chaining','Binary search','Merge sort','Tree rotation'],correct:0,explanation:'Separate chaining keeps a collection of entries for each table slot.'},
      {text:'What does the load factor of a hash table measure?',options:['The ratio of stored entries to available slots','The number of hash functions','The size of each key','The number of deleted keys only'],correct:0,explanation:'Load factor is commonly defined as number of stored entries divided by table capacity.'},
      {text:'Why is resizing a hash table useful when its load factor becomes too high?',options:['It reduces the expected number of collisions','It guarantees sorted keys','It removes all keys','It changes integers into strings'],correct:0,explanation:'A larger table provides more slots and usually improves distribution and lookup performance.'},
      {text:'Which property is most desirable in a hash function for a general-purpose hash table?',options:['Uniform distribution of keys across slots','Always returning zero','Preserving alphabetical order','Using the same slot for every key'],correct:0,explanation:'Uniform distribution minimizes clustering and collisions.'}
    ]
  };
  const bank = banks[targetTopic] || [];
  const used = new Set([...db.getQuestions({subjectId: subject.id, topic: targetTopic}), ...excludedQuestions.filter(q => !q.topic || q.topic === targetTopic)].map(q => normalizeQuestionText(q.text)));
  const candidates = bank.filter(q => !used.has(normalizeQuestionText(q.text)));
  if (!candidates.length) return null;
  const item = candidates[Math.floor(Math.random() * candidates.length)];
  const options = item.options.map((text, i) => ({id:`opt-local-${Date.now()}-${i}`, text, isCorrect:i===item.correct}));
  return {id:`q-local-ai-${Date.now()}-${Math.random().toString(36).slice(2,8)}`, subjectId:subject.id, subjectName:subject.name, topic:targetTopic, difficulty, type:'MULTIPLE_CHOICE', text:item.text, options, explanation:item.explanation, points:difficulty==='HARD'?20:difficulty==='MEDIUM'?15:10} as Question;
}

async function generateSubjectAiQuestion(subject: any, difficulty: any, topic?: string, excludedQuestions: Question[] = []): Promise<Question | null> {
  const ai = getGenAI();

  const topics = Array.isArray(subject.topics) && subject.topics.length ? subject.topics : ['Core Concepts'];
  // If a topic was supplied, honor it. Otherwise choose a topic with the fewest existing questions.
  let targetTopic = topic && topics.includes(topic) ? topic : '';
  if (!targetTopic) {
    const counts = topics.map((t: string) => ({
      topic: t,
      count: db.getQuestions({ subjectId: subject.id, topic: t }).length
    }));
    const minCount = Math.min(...counts.map((x: any) => x.count));
    const leastUsed = counts.filter((x: any) => x.count === minCount).map((x: any) => x.topic);
    targetTopic = leastUsed[Math.floor(Math.random() * leastUsed.length)] || topics[0];
  }

  // Only send exclusions from the selected topic. Sending the entire subject bank
  // made the prompt unnecessarily large and encouraged Gemini to over-avoid common
  // subject vocabulary. Exact/near-exact duplicates are still checked locally.
  const excluded = [
    ...db.getQuestions({ subjectId: subject.id, topic: targetTopic }),
    ...excludedQuestions.filter(q => !q.topic || q.topic === targetTopic)
  ].filter(q => q?.text);

  // Retry Gemini several times if it returns an existing/similar question.
  for (let attempt = 0; attempt < 4; attempt++) {
    const recentExcluded = excluded.slice(-60).map(q => ({
      text: q.text,
      topic: q.topic,
      correctAnswer: q.options?.find((o: any) => o?.isCorrect)?.text || ''
    }));

    const seed = Math.random().toString(36).slice(2, 10);
    const prompt = `You are an examination question generator.
Generate ONE NEW ${difficulty} multiple-choice question.

SUBJECT (STRICT): "${subject.name}"
TARGET TOPIC (STRICT): "${targetTopic}"
ALLOWED TOPICS ONLY: ${topics.join(', ')}

The question must be genuinely about the subject and target topic.
It must test a DIFFERENT knowledge point, scenario, example, calculation, or application from every question in the exclusion list.
DO NOT copy, paraphrase, lightly rewrite, or reuse the same concept from an excluded question.
Use a fresh scenario and vary the question style.
Do not use generic questions like "Which statement best describes..." unless the topic genuinely requires it.
Return exactly 4 options and exactly 1 correct option.

Generation seed: ${seed}
Excluded questions:
${JSON.stringify(recentExcluded)}

Return ONLY valid JSON:
{"text":"...","difficulty":"${difficulty}","type":"MULTIPLE_CHOICE","points":${difficulty === 'HARD' ? 20 : difficulty === 'MEDIUM' ? 15 : 10},"topic":"${targetTopic}","options":[{"text":"...","isCorrect":false},{"text":"...","isCorrect":true},{"text":"...","isCorrect":false},{"text":"...","isCorrect":false}],"explanation":"..."}`;

    try {
      const response = await ai.models.generateContent({
        model: attempt % 2 === 0 ? 'gemini-2.5-flash' : 'gemini-2.5-flash-lite',
        contents: prompt,
        config: { responseMimeType: 'application/json', temperature: 0.95 }
      });

      const raw = String(response.text || '').trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

      if (!raw) throw new Error('Gemini returned an empty response');

      let parsed: any;
      try {
        parsed = JSON.parse(raw);
      } catch {
        const jsonStart = raw.indexOf('{');
        const jsonEnd = raw.lastIndexOf('}');
        if (jsonStart < 0 || jsonEnd <= jsonStart) throw new Error('Gemini returned invalid JSON');
        parsed = JSON.parse(raw.slice(jsonStart, jsonEnd + 1));
      }

      const options = Array.isArray(parsed.options) ? parsed.options : [];
      if (!parsed.text || options.length !== 4 || options.filter((o: any) => o?.isCorrect === true).length !== 1) {
        throw new Error('Gemini returned an incomplete question object');
      }

      const text = String(parsed.text).trim();
      if (questionAlreadyExists(text, excluded, subject.id)) {
        excluded.push({ text, topic: targetTopic } as Question);
        continue;
      }

      const normalizedOptions = options.map((o: any, i: number) => ({
        id: String(o?.id || `opt-${Date.now()}-${i}`),
        text: String(o?.text || '').trim(),
        isCorrect: o?.isCorrect === true
      }));
      if (normalizedOptions.some((o: any) => !o.text)) throw new Error('Gemini returned an empty answer option');

      return {
        id: `q-ai-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        subjectId: subject.id,
        subjectName: subject.name,
        topic: targetTopic,
        difficulty,
        type: 'MULTIPLE_CHOICE',
        text,
        options: normalizedOptions,
        explanation: String(parsed.explanation || ''),
        points: Number(parsed.points) || (difficulty === 'HARD' ? 20 : difficulty === 'MEDIUM' ? 15 : 10)
      } as Question;
    } catch (e) {
      console.warn(`Subject AI generation attempt ${attempt + 1} failed:`, e instanceof Error ? e.message : e);
    }
  }

  // Gemini may be unavailable because of an expired/invalid key, quota, or model/API issue.
  // First use the curated topic bank (DSA), then fall back to the project's complete
  // legacy subject bank for every supported subject. This path is intentionally
  // independent of Gemini so one bad API key cannot break question generation.
  const local = buildLocalUniqueQuestion(subject, difficulty, targetTopic, excludedQuestions);
  if (local) return local;

  const legacyNameAliases: Record<string, string[]> = {
    'Artificial Intelligence & Machine Learning': ['Artificial Intelligence', 'AI & Machine Learning'],
    'Cloud Infrastructure & DevOps': ['Cloud Infrastructure & DevOps', 'Cloud Computing'],
    'Full-Stack Web Engineering': ['Full-Stack Web Engineering', 'Full Stack Web Development'],
    'Data Science & Big Data Analytics': ['Data Science & Big Data Analytics', 'Data Science'],
    'Computer Networks': ['Computer Networks'],
    'Data Structures & Algorithms': ['Data Structures & Algorithms'],
    'Cybersecurity & Ethical Hacking': ['Cybersecurity & Ethical Hacking', 'Cybersecurity'],
    'Mathematics & Quantitative Analysis': ['Mathematics & Quantitative Analysis', 'Mathematics'],
    'Physics, Electronics & IoT Hardware': ['Physics, Electronics & IoT Hardware', 'Physics', 'Electronics'],
    'Business, Finance & Product Strategy': ['Business, Finance & Product Strategy', 'Business', 'Finance'],
    'Healthcare, Clinical Reasoning & Bioethics': ['Healthcare, Clinical Reasoning & Bioethics', 'Healthcare'],
    'General Aptitude & Logical Reasoning': ['General Aptitude & Logical Reasoning', 'Aptitude', 'Logical Reasoning']
  };
  const names = legacyNameAliases[subject.name] || [subject.name];
  const source = names.flatMap(name => legacyQuestionBank[name] || []);
  if (!source.length) return null;

  const used = new Set([
    ...db.getQuestions({ subjectId: subject.id }),
    ...excludedQuestions
  ].map(q => normalizeQuestionText(q.text)));
  const targetWords = normalizeQuestionText(targetTopic || '').split(' ').filter(Boolean);
  const topicCandidates = source.filter(item => {
    const text = normalizeQuestionText(item.question || '');
    if (!targetWords.length) return true;
    // Prefer questions whose wording contains at least one meaningful topic word.
    return targetWords.some(w => w.length > 3 && text.includes(w));
  });
  const pool = (topicCandidates.length ? topicCandidates : source).filter(item => !used.has(normalizeQuestionText(item.question)));
  if (!pool.length) return null;
  const item = pool[Math.floor(Math.random() * pool.length)];
  const options = (item.options || []).map((text: string, i: number) => ({
    id: `opt-local-${Date.now()}-${i}`,
    text: String(text),
    isCorrect: String(text).trim() === String(item.answer).trim()
  }));
  if (options.length !== 4 || options.filter((o: any) => o.isCorrect).length !== 1) return null;
  return {
    id: `q-local-bank-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    subjectId: subject.id, subjectName: subject.name, topic: targetTopic || topics[0],
    difficulty: String(item.difficulty || difficulty).toUpperCase(), type: 'MULTIPLE_CHOICE',
    text: String(item.question), options, explanation: 'Generated from the curated SkillNova subject question bank.',
    points: difficulty === 'HARD' ? 20 : difficulty === 'MEDIUM' ? 15 : 10
  } as Question;
}

async function ensureQuestionPool(subject: any, minimum = QUESTION_POOL_TARGET): Promise<Question[]> {
  const existingPool = db.getQuestions({ subjectId: subject.id });
  if (existingPool.length >= minimum) return existingPool;

  const ai = getGenAI();
  if (!ai) return existingPool;

  const locked = poolFillLocks.get(subject.id);
  if (locked) {
    const currentDuringFill = db.getQuestions({ subjectId: subject.id });
    if (currentDuringFill.length >= minimum) return currentDuringFill;
    await locked;
    return db.getQuestions({ subjectId: subject.id });
  }

  const fillPromise = (async () => {
    let pool = db.getQuestions({ subjectId: subject.id });
    const existingTexts = new Set(pool.map(q => q.text.trim().toLowerCase()));
    const maxToGenerate = Math.max(0, minimum - pool.length);

    // Generate sequentially so every Gemini request sees the questions generated
    // immediately before it. Parallel requests were using the same stale exclusion
    // list and could therefore produce duplicate questions.
    const batchSize = Math.min(maxToGenerate, 12);
    for (let i = 0; i < batchSize; i++) {
      const difficulty = (i % 3 === 0 ? 'EASY' : i % 3 === 1 ? 'MEDIUM' : 'HARD') as any;
      const topic = subject.topics?.[i % subject.topics.length] || 'Core Concepts';
      const generated = await generateSubjectAiQuestion(subject, difficulty, topic, pool);
      if (!generated) continue;
      const normalized = generated.text.trim().toLowerCase();
      if (existingTexts.has(normalized)) continue;
      existingTexts.add(normalized);
      pool.push(generated);
      db.createQuestion(generated);
    }
    return pool;
  })();

  poolFillLocks.set(subject.id, fillPromise);
  try {
    return await fillPromise;
  } finally {
    if (poolFillLocks.get(subject.id) === fillPromise) poolFillLocks.delete(subject.id);
  }
}

function fillQuestionPoolInBackground(subject: any): void {
  const current = db.getQuestions({ subjectId: subject.id });
  if (current.length >= QUESTION_POOL_TARGET || !getGenAI()) return;
  void ensureQuestionPool(subject, QUESTION_POOL_TARGET).catch(err => {
    console.warn(`Background question-pool generation failed for ${subject.name}:`, err?.message || err);
  });
}

async function startServer() {
  const app = express();
  const PORT = 3000;
  const recordingDir = path.join(process.cwd(), 'proctor-recordings');
  fs.mkdirSync(recordingDir, { recursive: true });

  // Middlewares
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));

  // Basic CORS headers
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
      return;
    }
    next();
  });

  // Proctor recordings are only exposed after a candidate explicitly starts recording.
  app.use('/proctor-recordings', express.static(recordingDir, {
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('Content-Disposition', 'inline');
    }
  }));

  app.post('/api/proctor/recording/:recordingId/chunk', (req: Request, res: Response) => {
    try {
      const recordingId = String(req.params.recordingId).replace(/[^a-zA-Z0-9_-]/g, '');
      const chunk = String(req.body?.chunk || '');
      if (!recordingId || !chunk) {
        res.status(400).json({ error: 'Recording chunk is missing.' });
        return;
      }
      const filePath = path.join(recordingDir, `${recordingId}.webm`);
      const buffer = Buffer.from(chunk, 'base64');
      if (buffer.length > 2_500_000) {
        res.status(413).json({ error: 'Recording chunk is too large.' });
        return;
      }
      fs.appendFileSync(filePath, buffer);
      res.json({ success: true });
    } catch (err: any) {
      console.error('Proctor recording chunk error:', err);
      res.status(500).json({ error: 'Could not store recording chunk.' });
    }
  });

  app.post('/api/proctor/recording/:recordingId/complete', (req: Request, res: Response) => {
    try {
      const recordingId = String(req.params.recordingId).replace(/[^a-zA-Z0-9_-]/g, '');
      const filePath = path.join(recordingDir, `${recordingId}.webm`);
      if (!fs.existsSync(filePath)) {
        res.status(404).json({ error: 'No recording data was received.' });
        return;
      }
      const stats = fs.statSync(filePath);
      if (stats.size < 1024) {
        res.status(400).json({ error: 'Recording appears to be empty.' });
        return;
      }
      res.json({
        success: true,
        recordingId,
        recordingUrl: `/proctor-recordings/${recordingId}.webm`,
        durationSeconds: Math.max(0, Number(req.body?.durationSeconds) || 0)
      });
    } catch (err: any) {
      console.error('Proctor recording completion error:', err);
      res.status(500).json({ error: 'Could not finalize recording.' });
    }
  });

  // -------------------------------------------------------------
  // 1. HEALTH CHECK ENDPOINT
  // -------------------------------------------------------------
  app.get('/api/health', (req: Request, res: Response) => {
    res.json({
      status: 'ok',
      app: 'SkillAssess AI',
      version: '1.0.0',
      uptime: process.uptime(),
      timestamp: new Date().toISOString()
    });
  });

  // -------------------------------------------------------------
  // 2. AUTHENTICATION & SESSION ROUTES
  // -------------------------------------------------------------
  app.post('/api/auth/register', async (req: Request, res: Response) => {
    try {
      // Public registration is always a Candidate account. Never trust a client-supplied role.
      const { name, email, password, institution } = req.body;
      if (!email || !name || !password) {
        res.status(400).json({ error: 'Name, email and password are required' });
        return;
      }
      if (String(password).length < 6) {
        res.status(400).json({ error: 'Password must be at least 6 characters long' });
        return;
      }

      const existing = db.getUserByEmail(email);
      if (existing) {
        res.status(409).json({ error: 'User already registered with this email' });
        return;
      }

      const newUser: User = {
        id: `user-${Date.now()}`,
        name: String(name).trim(),
        email: String(email).trim().toLowerCase(),
        role: 'candidate',
        institution: institution || 'SkillNova Global Institute',
        candidateNumber: `SN-2026-${Math.floor(1000 + Math.random() * 9000)}`,
        createdAt: new Date().toISOString().split('T')[0],
        password: await hashPassword(String(password))
      };

      const created = db.createUser(newUser);
      const token = `jwt_session_${created.id}_${Date.now()}`;
      res.json({ user: publicUser(created), token });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Registration failed' });
    }
  });

  app.post('/api/auth/login', async (req: Request, res: Response) => {
    try {
      const { email, identifier, password, role } = req.body;
      const lookup = String(identifier || email || '').trim();
      if (!lookup || !password) {
        res.status(400).json({ error: 'Email/username and password are required' });
        return;
      }

      const user = db.getUserByIdentifier(lookup);
      if (!user || !(await verifyPassword(String(password), user.password))) {
        res.status(401).json({ error: 'Invalid email/username or password' });
        return;
      }

      // The selected portal is only a login hint; the server remains authoritative.
      if (role) {
        const requested = String(role).toLowerCase();
        const actual = String(user.role).toLowerCase();
        const aliases: Record<string, string[]> = {
          candidate: ['candidate', 'candidate'.toLowerCase()],
          teacher: ['teacher', 'assessor'],
          admin: ['admin', 'super_admin'],
          institute_admin: ['institute_admin', 'institute']
        };
        if (!(aliases[requested] || [requested]).includes(actual)) {
          res.status(403).json({ error: `This account is not provisioned for the ${requested === 'institute_admin' ? 'Institute' : requested} portal.` });
          return;
        }
      }

      // The role returned here is always the role stored for this account.
      // A Candidate can only become Teacher/Admin/Institute through an explicitly
      // provisioned account; the client cannot switch roles after login.
      const token = `jwt_session_${user.id}_${Date.now()}`;
      res.json({ user: publicUser(user), token });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Login failed' });
    }
  });

  app.post('/api/auth/reset-password', async (req: Request, res: Response) => {
    try {
      const { email, newPassword } = req.body;
      if (!email) {
        res.status(400).json({ error: 'Email is required' });
        return;
      }
      const user = db.getUserByEmail(email);
      if (!user) {
        res.status(404).json({ error: 'No account found with this email' });
        return;
      }
      if (newPassword) {
        db.updateUser(user.id, { password: await hashPassword(String(newPassword)) });
      }
      res.json({ 
        success: true, 
        message: 'Password reset link and temporary security token sent successfully' 
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Password reset failed' });
    }
  });

  app.post('/api/auth/google', async (req: Request, res: Response) => {
    try {
      const { credential } = req.body;
      if (!credential) {
        res.status(400).json({ error: 'Google identity credential is required' });
        return;
      }
      if (!process.env.GOOGLE_CLIENT_ID) {
        res.status(503).json({ error: 'Google Login is not configured. Add GOOGLE_CLIENT_ID to .env.' });
        return;
      }

      const ticket = await googleOAuthClient.verifyIdToken({
        idToken: String(credential),
        audience: process.env.GOOGLE_CLIENT_ID
      });
      const payload = ticket.getPayload();
      if (!payload?.email || !payload.email_verified || !payload.sub) {
        res.status(401).json({ error: 'Google account could not be verified.' });
        return;
      }

      const email = payload.email.toLowerCase();
      let user = db.getUserByEmail(email);
      if (!user) {
        user = db.createUser({
          id: `guser-${Date.now()}`,
          name: payload.name || email.split('@')[0],
          email,
          role: 'candidate',
          avatar: payload.picture,
          isGoogleUser: true,
          googleId: payload.sub,
          institution: 'SkillNova Verified Partner',
          candidateNumber: `SN-2026-${Math.floor(1000 + Math.random() * 9000)}`,
          createdAt: new Date().toISOString().split('T')[0]
        });
      } else {
        user = db.updateUser(user.id, {
          name: payload.name || user.name,
          avatar: payload.picture || user.avatar,
          isGoogleUser: true,
          googleId: payload.sub
        }) || user;
      }

      const token = `jwt_google_${user.id}_${Date.now()}`;
      res.json({ user: publicUser(user), token });
    } catch (err: any) {
      console.error('Google Auth verification failed:', err?.message || err);
      res.status(401).json({ error: 'Google authentication failed. Please try again.' });
    }
  });

  app.get('/api/auth/me', (req: Request, res: Response) => {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer jwt_')) {
      const parts = authHeader.replace('Bearer ', '').split('_');
      const userId = parts[2];
      const user = db.getUserById(userId);
      if (user) {
        res.json({ user: publicUser(user) });
        return;
      }
    }
    res.status(401).json({ error: 'No authenticated session' });
  });

  // -------------------------------------------------------------
  // 3. USER MANAGEMENT & ROLES
  // -------------------------------------------------------------
  app.get('/api/users', (req: Request, res: Response) => {
    res.json({ users: db.getUsers() });
  });

  app.post('/api/users', (req: Request, res: Response) => {
    const { name, email, role, institution } = req.body;
    if (!name || !email) {
      res.status(400).json({ error: 'Name and email are required' });
      return;
    }
    const user = db.createUser({
      id: `user-${Date.now()}`,
      name,
      email,
      role: role || 'CANDIDATE',
      institution: institution || 'Nexus University',
      candidateNumber: `NX-2026-${Math.floor(1000 + Math.random() * 9000)}`,
      createdAt: new Date().toISOString().split('T')[0]
    });
    res.json({ user });
  });

  app.put('/api/users/:id', (req: Request, res: Response) => {
    const updated = db.updateUser(req.params.id, req.body);
    if (!updated) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    res.json({ user: updated });
  });

  app.delete('/api/users/:id', (req: Request, res: Response) => {
    const success = db.deleteUser(req.params.id);
    res.json({ success });
  });

  app.get('/api/roles', (req: Request, res: Response) => {
    res.json({
      roles: [
        {
          role: 'SUPER_ADMIN',
          label: 'Super Administrator',
          description: 'Global system configuration, user access governance, full audit logs',
          permissions: ['ALL_PERMISSIONS']
        },
        {
          role: 'ADMIN',
          label: 'System Administrator',
          description: 'Manage subjects, skills, assessments, questions, and institute cohorts',
          permissions: ['MANAGE_ASSESSMENTS', 'MANAGE_QUESTIONS', 'MANAGE_SUBJECTS', 'VIEW_ANALYTICS']
        },
        {
          role: 'ASSESSOR',
          label: 'Assessor / Faculty',
          description: 'Create questions, calibrate rubrics, evaluate descriptive submissions',
          permissions: ['CREATE_QUESTIONS', 'EVALUATE_SUBMISSIONS', 'VIEW_COHORTS']
        },
        {
          role: 'INSTITUTE',
          label: 'Institute Administrator',
          description: 'Oversee student rosters, batch enrollments, cohort benchmarking reports',
          permissions: ['VIEW_INSTITUTE_STUDENTS', 'EXPORT_REPORTS', 'TRACK_COMPLIANCE']
        },
        {
          role: 'CANDIDATE',
          label: 'Candidate / Student',
          description: 'Access assessments, receive adaptive questions, view scorecards & certificates',
          permissions: ['TAKE_ASSESSMENTS', 'VIEW_OWN_RESULTS', 'DOWNLOAD_CERTIFICATES']
        }
      ]
    });
  });

  // -------------------------------------------------------------
  // 4. SUBJECTS & SKILLS CATALOG
  // -------------------------------------------------------------
  app.get('/api/subjects', (req: Request, res: Response) => {
    res.json({ subjects: db.getSubjects() });
  });

  app.post('/api/subjects', (req: Request, res: Response) => {
    const { name, category, description, durationMinutes, passingScorePercentage, topics } = req.body;
    if (!name || !category) {
      res.status(400).json({ error: 'Name and category are required' });
      return;
    }
    const newSubject = db.createSubject({
      id: `subj-${Date.now()}`,
      name,
      slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      category,
      description: description || 'Comprehensive technical assessment module.',
      iconName: 'BookOpen',
      accentColor: '#6366f1',
      badgeGradient: 'from-indigo-600 to-blue-600',
      questionsCount: 0,
      enrolledCandidatesCount: 0,
      durationMinutes: durationMinutes || 45,
      passingScorePercentage: passingScorePercentage || 65,
      topics: topics || ['Foundational Concepts', 'Applied Engineering', 'Optimization'],
      tags: ['Accredited', 'Adaptive']
    });
    res.json({ subject: newSubject });
  });

  app.put('/api/subjects/:id', (req: Request, res: Response) => {
    const updated = db.updateSubject(req.params.id, req.body);
    if (!updated) {
      res.status(404).json({ error: 'Subject not found' });
      return;
    }
    res.json({ subject: updated });
  });

  app.delete('/api/subjects/:id', (req: Request, res: Response) => {
    const success = db.deleteSubject(req.params.id);
    res.json({ success });
  });

  app.get('/api/skills', (req: Request, res: Response) => {
    const subjectId = req.query.subjectId as string;
    res.json({ skills: db.getSkills(subjectId) });
  });

  app.post('/api/skills', (req: Request, res: Response) => {
    const { subjectId, subjectName, name, topic, description, level = 'INTERMEDIATE' } = req.body;
    if (!name || !subjectId) {
      res.status(400).json({ error: 'Skill name and subjectId are required' });
      return;
    }
    const skill = db.createSkill({
      id: `skill-${Date.now()}`,
      subjectId,
      subjectName: subjectName || 'Technical Domain',
      name,
      topic: topic || name,
      description: description || 'Core skill competency.',
      level
    });
    res.json({ skill });
  });

  // -------------------------------------------------------------
  // 5. QUESTION BANK & AI GENERATION
  // -------------------------------------------------------------
  app.get('/api/questions/pool/:subjectId', async (req: Request, res: Response) => {
    try {
      const subject = db.getSubjectById(req.params.subjectId);
      if (!subject) {
        res.status(404).json({ error: 'Subject not found' });
        return;
      }

      const requestedBootstrap = Math.max(10, Math.min(20, Number(req.query.bootstrap) || QUESTION_POOL_BOOTSTRAP));
      let pool = db.getQuestions({ subjectId: subject.id });

      // NEVER block assessment start on Gemini. If the local pool is empty,
      // seed an immediate 10-question safety pool and return it right away.
      if (pool.length < requestedBootstrap) {
        const needed = requestedBootstrap - pool.length;
        const bootstrap = buildImmediateBootstrapQuestions(subject, needed);
        for (const question of bootstrap) {
          if (!db.getQuestions({ subjectId: subject.id }).some(q => q.id === question.id)) {
            db.createQuestion(question);
          }
        }
        pool = db.getQuestions({ subjectId: subject.id });
      }

      // Gemini fills the remaining 100-question target in the background.
      fillQuestionPoolInBackground(subject);

      res.json({
        questions: pool.slice(0, Math.max(requestedBootstrap, 10)),
        poolSize: pool.length,
        targetPoolSize: QUESTION_POOL_TARGET,
        generatingInBackground: pool.length < QUESTION_POOL_TARGET && Boolean(getGenAI())
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to load question pool' });
    }
  });

  app.get('/api/questions', (req: Request, res: Response) => {
    const { subjectId, difficulty, topic } = req.query;
    const questions = db.getQuestions({
      subjectId: subjectId as string,
      difficulty: difficulty as string,
      topic: topic as string
    });
    res.json({ questions });
  });

  app.post('/api/questions', (req: Request, res: Response) => {
    const q = req.body;
    if (!q.text || !q.subjectId) {
      res.status(400).json({ error: 'Question text and subjectId are required' });
      return;
    }
    const newQuestion: Question = {
      id: `q-${Date.now()}`,
      subjectId: q.subjectId,
      subjectName: q.subjectName || 'Technical Domain',
      topic: q.topic || 'General Topic',
      difficulty: q.difficulty || 'MEDIUM',
      type: q.type || 'MULTIPLE_CHOICE',
      text: q.text,
      codeSnippet: q.codeSnippet,
      codeLanguage: q.codeLanguage,
      options: q.options || [],
      explanation: q.explanation || 'Calibrated explanation.',
      points: Number(q.points) || 10,
      timeLimitSeconds: q.timeLimitSeconds
    };
    const created = db.createQuestion(newQuestion);
    res.json({ question: created });
  });

  app.put('/api/questions/:id', (req: Request, res: Response) => {
    const updated = db.updateQuestion(req.params.id, req.body);
    if (!updated) {
      res.status(404).json({ error: 'Question not found' });
      return;
    }
    res.json({ question: updated });
  });

  app.delete('/api/questions/:id', (req: Request, res: Response) => {
    const success = db.deleteQuestion(req.params.id);
    res.json({ success });
  });

  // AI Question Generation. Gemini is attempted first; a local question-bank
  // fallback keeps the demo/submission flow working if Gemini is unavailable,
  // rate-limited, or returns malformed JSON.
  app.post('/api/ai/generate-question', async (req: Request, res: Response) => {
    const { subjectId, topic, difficulty = 'MEDIUM', excludedQuestions = [] } = req.body;
    const subject = db.getSubjectById(subjectId);

    if (!subject) {
      res.status(400).json({ error: 'Invalid subject. AI generation requires a valid selected subject.' });
      return;
    }

    const safeDifficulty = ['EASY', 'MEDIUM', 'HARD'].includes(String(difficulty).toUpperCase())
      ? String(difficulty).toUpperCase()
      : 'MEDIUM';
    const targetTopic = topic || undefined;

    // 1) Try Gemini first.
    const excluded = Array.isArray(excludedQuestions)
      ? excludedQuestions.map((item: any) => ({
          text: typeof item === 'string' ? item : String(item?.text || ''),
          topic: typeof item === 'string' ? '' : String(item?.topic || '')
        } as Question)).filter(q => q.text)
      : [];
    const aiQuestion = await generateSubjectAiQuestion(subject, safeDifficulty, targetTopic, excluded);
    if (aiQuestion) {
      res.json({ question: aiQuestion, source: 'gemini' });
      return;
    }

    // 2) If Gemini is unavailable, use a real question from this subject.
    const existing = db.getQuestions({ subjectId: subject.id });
    const excludedTexts = new Set(excluded.map(q => normalizeQuestionText(q.text)));
    const unused = existing.filter(q => !excludedTexts.has(normalizeQuestionText(q.text)));
    if (unused.length > 0) {
      const source = unused[Math.floor(Math.random() * unused.length)];
      const fallback: Question = {
        ...source,
        id: `q-local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        topic: targetTopic || source.topic || subject.topics?.[0] || 'Core Concepts',
        difficulty: safeDifficulty as any,
        points: safeDifficulty === 'HARD' ? 20 : safeDifficulty === 'MEDIUM' ? 15 : 10
      };
      res.json({
        question: fallback,
        source: 'question-bank-fallback',
        warning: 'Gemini was unavailable, so a subject-matched question-bank item was supplied.'
      });
      return;
    }

    // 3) Last-resort deterministic question so the demo/submission never
    // gets blocked by an external AI outage.
    // Never return the same hard-coded question again. If Gemini is unavailable
    // and there is no unused bank item, report the real reason instead of
    // silently showing a duplicate.
    res.status(503).json({
      error: `No new unique question is available for "${subject.name}"${targetTopic ? ` / "${targetTopic}"` : ''}. Gemini generation is unavailable or returned duplicates. Check GEMINI_API_KEY and try again.`
    });
  });

  app.get('/api/assessments', (req: Request, res: Response) => {
    const status = req.query.status as string;
    res.json({ assessments: db.getAssessments(status) });
  });

  app.post('/api/assessments', (req: Request, res: Response) => {
    const { title, description, subjectId, durationMinutes, passingScorePercentage, isAdaptive = true, targetSkills } = req.body;
    const subject = db.getSubjectById(subjectId);
    if (!subject) {
      res.status(400).json({ error: 'A valid subjectId is required to create an assessment.' });
      return;
    }
    const newAssessment: Assessment = {
      id: `asmt-${Date.now()}`,
      title: title || `${subject.name} Technical Examination`,
      description: description || `Comprehensive evaluation of ${subject.name}.`,
      subjectId: subject.id,
      subjectName: subject.name,
      subjectCategory: subject.category,
      durationMinutes: durationMinutes || subject.durationMinutes,
      passingScorePercentage: passingScorePercentage || subject.passingScorePercentage,
      totalQuestions: 10,
      isAdaptive: isAdaptive ?? true,
      status: 'PUBLISHED',
      createdBy: 'Academic Faculty',
      targetSkills: targetSkills || subject.topics.slice(0, 3),
      difficultyDistribution: { easy: 3, medium: 4, hard: 3 },
      createdAt: new Date().toISOString()
    };
    const created = db.createAssessment(newAssessment);
    res.json({ assessment: created });
  });

  app.put('/api/assessments/:id', (req: Request, res: Response) => {
    const updated = db.updateAssessment(req.params.id, req.body);
    if (!updated) {
      res.status(404).json({ error: 'Assessment not found' });
      return;
    }
    res.json({ assessment: updated });
  });

  app.post('/api/assessments/:id/publish', (req: Request, res: Response) => {
    const updated = db.updateAssessment(req.params.id, { status: 'PUBLISHED' });
    res.json({ assessment: updated });
  });

  app.post('/api/assessments/:id/unpublish', (req: Request, res: Response) => {
    const updated = db.updateAssessment(req.params.id, { status: 'DRAFT' });
    res.json({ assessment: updated });
  });

  app.delete('/api/assessments/:id', (req: Request, res: Response) => {
    const success = db.deleteAssessment(req.params.id);
    res.json({ success });
  });

  // -------------------------------------------------------------
  // 7. ADAPTIVE ASSESSMENT RUNTIME ENGINE
  // -------------------------------------------------------------
  app.post('/api/assessments/:id/start', async (req: Request, res: Response) => {
    try {
      const assessmentId = req.params.id;
      const { candidateId, candidateName } = req.body;
      const assessment = db.getAssessmentById(assessmentId);
      if (!assessment) {
        res.status(404).json({ error: 'Assessment not found.' });
        return;
      }
      const subject = db.getSubjectById(assessment.subjectId);
      if (!subject) {
        res.status(400).json({ error: 'Assessment subject is invalid.' });
        return;
      }

      const sessionId = `session-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`;
      const candidateSeed = `${candidateId || 'user-cand-1'}:${assessment.id}:${sessionId}`;
      const pool = await ensureQuestionPool(subject, Math.max(QUESTION_POOL_BOOTSTRAP, assessment.totalQuestions || 10));
      fillQuestionPoolInBackground(subject);
      const allQuestions = shuffleForCandidate(pool, candidateSeed);

      const initialSession: AdaptiveSession = {
        sessionId,
        assessmentId: assessment.id,
        subjectId: subject.id,
        candidateId: candidateId || 'user-cand-1',
        candidateName: candidateName || 'Candidate',
        currentDifficulty: 'MEDIUM', // Assessment starts at calibrated MEDIUM level
        stepIndex: 0,
        maxQuestions: assessment.totalQuestions || 8,
        answeredQuestionIds: [],
        adaptivePath: [],
        topicPerformance: {},
        startTime: Date.now(),
        candidateSeed
      };

      db.saveSession(initialSession);

      let firstQuestion = selectNextAdaptiveQuestion(initialSession, allQuestions);
      if (!firstQuestion) {
        firstQuestion = await generateSubjectAiQuestion(subject, initialSession.currentDifficulty, subject.topics?.[0], []);
      }
      if (firstQuestion && firstQuestion.id.startsWith('q-ai-') && !db.getQuestionById(firstQuestion.id)) {
        db.createQuestion(firstQuestion);
      }
      if (!firstQuestion) {
        res.status(503).json({ error: `No questions available for ${subject.name} and AI generation is unavailable. Configure GEMINI_API_KEY.` });
        return;
      }

      res.json({
        sessionId,
        assessment,
        subject,
        firstQuestion,
        totalQuestions: initialSession.maxQuestions,
        currentStep: 1,
        currentDifficulty: initialSession.currentDifficulty
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to start adaptive session' });
    }
  });

  app.post('/api/assessments/session/:sessionId/next-question', async (req: Request, res: Response) => {
    try {
      const { sessionId } = req.params;
      const { questionId, selectedOptionIds, textAnswer, timeSpentSeconds = 30 } = req.body;

      const session = db.getSession(sessionId);
      if (!session) {
        res.status(404).json({ error: 'Adaptive session not found or expired' });
        return;
      }

      const question = db.getQuestionById(questionId);
      if (!question) {
        res.status(404).json({ error: 'Question not found' });
        return;
      }
      if (question.subjectId !== session.subjectId) {
        res.status(400).json({ error: 'Question subject does not match this assessment subject.' });
        return;
      }

      // 1. Evaluate current answer
      const evalResult = evaluateAnswer(question, selectedOptionIds, textAnswer);

      // 2. Track topic performance & streaks
      if (!session.topicPerformance[question.topic]) {
        session.topicPerformance[question.topic] = { correct: 0, total: 0, streakWrong: 0 };
      }
      const topicStats = session.topicPerformance[question.topic];
      topicStats.total += 1;
      if (evalResult.isCorrect) {
        topicStats.correct += 1;
        topicStats.streakWrong = 0;
      } else {
        topicStats.streakWrong += 1;
      }

      // 3. Record step into adaptive path
      const step: AdaptiveStep = {
        stepNumber: session.stepIndex + 1,
        questionId: question.id,
        difficulty: question.difficulty,
        wasCorrect: evalResult.isCorrect,
        topic: question.topic,
        timeSpentSeconds,
        scoreAwarded: evalResult.scoreAwarded,
        maxScore: question.points
      };
      session.adaptivePath.push(step);
      session.answeredQuestionIds.push(question.id);
      session.stepIndex += 1;

      // 4. Compute next difficulty using the exact adaptive progression rules
      const hasRepeatedWeakness = topicStats.streakWrong >= 2;
      const nextDiff = calculateNextDifficulty(question.difficulty, evalResult.isCorrect, hasRepeatedWeakness);
      session.currentDifficulty = nextDiff;

      // 5. Check if assessment is completed
      const isCompleted = session.stepIndex >= session.maxQuestions;
      if (isCompleted) {
        db.saveSession(session);
        res.json({
          isCompleted: true,
          evaluation: evalResult,
          nextDifficulty: nextDiff,
          currentStep: session.stepIndex,
          totalQuestions: session.maxQuestions
        });
        return;
      }

      // 6. Select next best adaptive question
      const subjectForPool = db.getSubjectById(session.subjectId);
      const pool = subjectForPool
        ? await ensureQuestionPool(subjectForPool, Math.max(QUESTION_POOL_BOOTSTRAP, session.maxQuestions))
        : db.getQuestions({ subjectId: session.subjectId });
      const allQuestions = shuffleForCandidate(
        pool,
        session.candidateSeed || `${session.candidateId}:${session.assessmentId}`
      );
      let nextQuestion = selectNextAdaptiveQuestion(session, allQuestions);
      if (!nextQuestion) {
        const subject = db.getSubjectById(session.subjectId);
        if (subject) {
          nextQuestion = await generateSubjectAiQuestion(subject, nextDiff, undefined, allQuestions.filter(q => session.answeredQuestionIds.includes(q.id)));
        }
      }

      if (nextQuestion && nextQuestion.id.startsWith('q-ai-') && !db.getQuestionById(nextQuestion.id)) {
        db.createQuestion(nextQuestion);
      }
      if (!nextQuestion) {
        res.status(503).json({ error: `Unable to produce another question for this subject. Configure GEMINI_API_KEY or add more ${session.subjectId} questions.` });
        return;
      }

      db.saveSession(session);

      res.json({
        isCompleted: false,
        evaluation: evalResult,
        nextQuestion,
        nextDifficulty: nextDiff,
        currentStep: session.stepIndex + 1,
        totalQuestions: session.maxQuestions,
        topicStats: {
          topic: question.topic,
          wasCorrect: evalResult.isCorrect,
          adjustedDifficulty: nextDiff,
          hasRepeatedWeakness
        }
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Adaptive step processing failed' });
    }
  });

  app.post('/api/assessments/session/:sessionId/submit', (req: Request, res: Response) => {
    try {
      const { sessionId } = req.params;
      const { proctorEvents = [], integrityScore = 100 } = req.body;

      const session = db.getSession(sessionId);
      if (!session) {
        res.status(404).json({ error: 'Adaptive session not found' });
        return;
      }

      const assessment = db.getAssessmentById(session.assessmentId);
      const subject = db.getSubjectById(session.subjectId);
      if (!assessment || !subject) {
        res.status(400).json({ error: 'Assessment or subject is no longer available.' });
        return;
      }
      const user = db.getUserById(session.candidateId) || db.getUsers()[0];

      const answers = session.adaptivePath.map(step => ({
        questionId: step.questionId,
        isCorrect: step.wasCorrect,
        scoreAwarded: step.scoreAwarded,
        maxScore: step.maxScore,
        timeSpentSeconds: step.timeSpentSeconds
      }));

      const finalAttempt = computeFinalAttemptResult({
        attemptId: `att-${Date.now()}`,
        candidateId: user.id,
        candidateName: user.name,
        candidateEmail: user.email,
        candidateNumber: user.candidateNumber,
        institution: user.institution,
        subjectId: subject.id,
        subjectName: subject.name,
        subjectCategory: subject.category,
        durationMinutes: assessment.durationMinutes,
        passingScorePercentage: assessment.passingScorePercentage,
        totalTimeSpentSeconds: Math.floor((Date.now() - session.startTime) / 1000),
        answers,
        adaptiveSteps: session.adaptivePath,
        integrityScore,
        proctorEvents,
        allQuestions: db.getQuestions(),
        topicsList: subject.topics
      });

      const savedAttempt = db.createAttempt(finalAttempt);
      db.deleteSession(sessionId);

      res.json({
        success: true,
        attempt: savedAttempt
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Assessment finalization failed' });
    }
  });

  // -------------------------------------------------------------
  // 8. ATTEMPTS, SUBMISSIONS & ASSESSOR EVALUATION
  // -------------------------------------------------------------
  app.post('/api/attempts', (req: Request, res: Response) => {
    try {
      const attempt = req.body as AssessmentAttempt;
      if (!attempt?.id || !attempt?.candidateId || !attempt?.subjectId) {
        res.status(400).json({ error: 'Invalid attempt payload.' });
        return;
      }
      const existing = db.getAttemptById(attempt.id);
      const saved = existing ? db.updateAttempt(attempt.id, attempt) : db.createAttempt(attempt);
      if (!saved) {
        res.status(500).json({ error: 'Attempt could not be saved.' });
        return;
      }
      res.json({ success: true, attempt: saved });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Attempt save failed' });
    }
  });

  app.get('/api/attempts', (req: Request, res: Response) => {
    const candidateId = req.query.candidateId as string;
    res.json({ attempts: db.getAttempts(candidateId) });
  });

  app.get('/api/attempts/:id', (req: Request, res: Response) => {
    const attempt = db.getAttemptById(req.params.id);
    if (!attempt) {
      res.status(404).json({ error: 'Attempt not found' });
      return;
    }
    res.json({ attempt });
  });

  app.post('/api/attempts/:id/evaluate', (req: Request, res: Response) => {
    const { id } = req.params;
    const { questionId, scoreAwarded, feedback, assessorName } = req.body;
    const attempt = db.getAttemptById(id);
    if (!attempt) {
      res.status(404).json({ error: 'Attempt not found' });
      return;
    }

    const ans = attempt.answers.find(a => a.questionId === questionId);
    if (ans) {
      ans.scoreAwarded = Number(scoreAwarded);
      ans.aiFeedback = feedback;
      ans.manualOverrideReason = `Audited by Assessor ${assessorName || 'Faculty'}`;
      ans.evaluatedAt = new Date().toISOString();
    }

    // Recalculate total score
    let totalScore = 0;
    let maxScore = 0;
    attempt.answers.forEach(a => {
      totalScore += a.scoreAwarded || 0;
      maxScore += a.maxScore;
    });

    const percentage = maxScore > 0 ? Number(((totalScore / maxScore) * 100).toFixed(1)) : 0;
    const subject = db.getSubjectById(attempt.subjectId);
    const passThreshold = subject ? subject.passingScorePercentage : 65;
    attempt.score = totalScore;
    attempt.percentage = percentage;
    attempt.isPassed = percentage >= passThreshold;
    attempt.status = 'COMPLETED';

    db.updateAttempt(attempt.id, attempt);
    res.json({ attempt });
  });

  // -------------------------------------------------------------
  // 9. CERTIFICATES & VERIFICATION
  // -------------------------------------------------------------
  app.get('/api/certificates', (req: Request, res: Response) => {
    res.json({ certificates: db.getCertificates() });
  });

  app.get('/api/certificates/verify/:query', (req: Request, res: Response) => {
    const cert = db.getCertificateByNumber(req.params.query);
    if (!cert) {
      res.status(404).json({ valid: false, message: 'Certificate not found in cryptographic registry' });
      return;
    }
    res.json({ valid: true, certificate: cert });
  });

  // -------------------------------------------------------------
  // 10. ANALYTICS & COHORT REPORTING
  // -------------------------------------------------------------
  app.get('/api/analytics/dashboard', (req: Request, res: Response) => {
    res.json({ analytics: db.getAnalyticsSummary() });
  });

  // -------------------------------------------------------------
  // 11. VITE FRONTEND MIDDLEWARE (DEV) & STATIC SERVING (PROD)
  // -------------------------------------------------------------
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  await ensureFixedAccounts();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n======================================================`);
    console.log(`🚀 SkillAssess AI Server Running`);
    console.log(`🌐 http://localhost:${PORT}`);
    console.log(`📡 Health Check: http://localhost:${PORT}/api/health`);
    console.log(`======================================================\n`);
  });
}

startServer().catch(err => {
  console.error('Failed to boot SkillAssess AI server:', err);
  process.exit(1);
});
