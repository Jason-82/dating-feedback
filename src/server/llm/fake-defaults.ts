/**
 * Registers the scripted fake-LLM handlers used when no API key is configured (local development).
 * Each owning module registers its own default handler as a side effect of being imported.
 */
import "../interview/fake-interviewer";
import "../extraction/fake-extractor";
