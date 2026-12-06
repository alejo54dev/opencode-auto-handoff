/**
*	auto-handoff.ts
*
*	OpenCode plugin — periodic + exit handoff writer, startup handoff reader.
*	Windowed buffer (window_size) writes .handoff/<timestamp>.md on cycle (if save_periodic) and on session exit.
*	Loads handoffs on startup. No keywords, no database.
*
*	Install: cp auto-handoff.ts ~/.config/opencode/plugins/auto-handoff.ts
*	Config:  ~/.config/opencode/auto-handoff.jsonc
*	Log:     ~/.config/opencode/auto-handoff.log
*	Output: <project>/.handoff/<timestamp>.md
*
*	@example ~/.config/opencode/auto-handoff.jsonc
*	{
*		"enabled": true,           // master switch
*		"window_size": 20,         // max buffer size; cycles when full, save if periodic
*		"load_on_start": true,     // load recent handoffs on startup
*		"max_load_files": 5,       // max recent handoff files to load on startup
*		"save_periodic": true,     // write handoff file on every buffer cycle
*		"save_on_exit": true,      // write handoff file on dispose/exit
*		"max_stored_files": 50,    // max .handoff/*.md files to keep (rotation)
*		"log_level": "info",       // silent, error, info, debug
*	}
*
*	@name auto-handoff plugin.
*	@version 1.1.29
*	@author Alejandro Carraretto
*	@assistant MiniMax-M3
*	@license AGPL-3.0
*	@compatibility OpenCode v2
*/

import { Plugin, type Context } from "@opencode/plugin" ;
import { mkdirSync, existsSync, appendFileSync, writeFileSync, readFileSync, readdirSync, unlinkSync } from "node:fs" ;
import { homedir } from "node:os" ;
import { join } from "node:path" ;

// ─── Paths ─────────────────────────────────────────────────────────────────

const CONFIG_DIR  = join( homedir(), ".config", "opencode" ) ;
const CONFIG_FILE = join( CONFIG_DIR, "auto-handoff.jsonc" ) ;
const LOG_FILE    = join( CONFIG_DIR, "auto-handoff.log" ) ;

// ─── Constants ─────────────────────────────────────────────────────────────

const LOG_LEVEL =
{
	SILENT : 0,
	ERROR  : 1,
	INFO   : 2,
	DEBUG  : 3,
} as const ;

const CONFIG : Config =
{
	enabled          : true, // master switch
	window_size      : 20,   // max buffer size; cycles when full, save if periodic
	load_on_start    : true, // load recent handoffs on startup
	max_load_files   : 5,    // max recent handoff files to load on startup
	save_periodic    : true, // write handoff file on every buffer cycle
	save_on_exit     : true, // write handoff file on dispose/exit
	max_stored_files : 50,   // max .handoff/*.md files to keep (rotation)
	log_level        : "info",
};

// Optional/additional chat content filter. (empty by default)
const FILTER_PATTERNS =
[
	// Reference: https://github.com/Opencode-DCP/opencode-dynamic-context-pruning/blob/master/lib/messages/utils.ts
	/<dcp[^>]*>[\s\S]*?<\/dcp[^>]*>/gi,
	/<\/?dcp[^>]*>/gi,
	/\[Tool output truncated/gi,
	/\[Old tool result/gi,
	/▣\s*(?:DCP|Compression)[\s\S]*/gi,
	/\[Compressed[\s\S]*/gi,
	// V2 synthetic blocks — fallback when stored metadata is unavailable
	/^\s*<(conversation-checkpoint|background-result|system-update|skill_content)[^>]*>[\s\S]*?(?:<\/\1[^>]*>|$)/i
];

// Host background-job sources are runtime notices, not conversation.
const RUNTIME_SOURCES = new Set( [ "shell", "subagent", "codemode", "image", "video" ] ) ;

// Identity of the synthetic resume message injected into the request context
const RESUME_ID = "handoff-resume" ;

// Per-session memory bound: active sessions kept in the capture map
const MAX_SESSIONS = 64 ;

// ─── Interfaces ────────────────────────────────────────────────────────────

interface Config
{
	enabled          : boolean ;
	window_size      : number ;
	load_on_start    : boolean ;
	max_load_files   : number ;
	save_periodic    : boolean ;
	save_on_exit     : boolean ;
	max_stored_files : number ;
	log_level        : "silent" | "error" | "info" | "debug" ;
}

// A message as exposed by the v2 context hook: model-facing content parts
interface MessageLike
{
	id? : string ;
	role : string ;
	content : Array<{ type : string; text? : string }> ;
	metadata? : Record<string, unknown> ;
}

// A stored session message as returned by ctx.session.context()
interface StoredMessage
{
	type : string ;
	text? : string ;
	content? : Array<{ type : string; text? : string }> ;
}

interface MessageEntry
{
	role: "user" | "assistant" ;
	content : string ;
}

// Per-session capture state: its own buffer and dedup set
interface SessionState
{
	messages   : MessageEntry[] ;
	seen       : Set<string> ;
	lastActive : number ;
}

// ─── Global Helpers ──────────────────────────────────────────────────────────

// Current local datetime as ISO-like string: "2026-07-06T20:30:26"
function timestamp() : string
{
	const utc    = new Date() ;
	const offset = utc.getTimezoneOffset() ;
	const local  = new Date( utc.getTime() - offset * 60 * 1000 ) ;

	return local.toISOString().slice( 0, 19 ) ;
}

// Load config from ~/.config/opencode/auto-handoff.jsonc, fall back to defaults
function loadConfig() : Config
{
	let file : Partial<Config> = {} ;
	let loaded = false ;

	try
	{
		file = Bun.JSONC.parse( readFileSync( CONFIG_FILE, "utf8" ) ) as Partial<Config> ;
		loaded = true ;
	}
	catch
	{
		log( LOG_LEVEL.ERROR, `Config not found or parse error at ${ CONFIG_FILE }` ) ;
	}

	Object.assign( CONFIG, file ) ;

	CONFIG.window_size      = Math.max( 1, CONFIG.window_size ) ;
	CONFIG.max_stored_files = Math.max( 1, CONFIG.max_stored_files ) ;
	CONFIG.max_load_files   = Math.max( 1, CONFIG.max_load_files ) ;

	log( LOG_LEVEL.INFO, loaded ? "Config loaded" : "Config loaded (defaults)" ) ;

	return CONFIG ;
}

// Append timestamped entry to ~/.config/opencode/auto-handoff.log
function log( level : number, message : string ) : void
{
	const min = LOG_LEVEL[ ( CONFIG.log_level ?? "info" ).toUpperCase() ] ?? LOG_LEVEL.ERROR ;

	if ( level > min ) return ;

	const label = Object.keys( LOG_LEVEL )[ level ] ?? "" ;

	try
	{
		appendFileSync( LOG_FILE, `[${ timestamp() }] [${ label }]: ${ message }\n` ) ;
	}
	catch {}
}

// ─── AutoHandoff ───────────────────────────────────────────────────────────

class AutoHandoff
{
	private config     : Config ;
	private handoffDir : string ;
	private client     : Context[ "session" ] ;

	private pendingHandoff   : MessageEntry[]  | null ;
	private sessions         : Map<string, SessionState> = new Map() ;
	private injected         = false ;
	private disposed         = false ;

	private _boundOnExit : () => void ;

	// Initialize plugin: bind exit listener, load handoffs if load_on_start
	constructor( config : Config, projectDir : string, client : Context[ "session" ] )
	{
		this.config     = config ;
		this.handoffDir = join( projectDir, ".handoff" ) ;
		this.client     = client ;

		this._boundOnExit = () => this.onExit() ;
		process.once( "exit", this._boundOnExit ) ;

		this.pendingHandoff = this.config.load_on_start ? this.loadHandoffs() : null ;
	}

	// Get (or create) the capture state for a session, evicting the least
	// recently active one when the map is full.
	protected stateFor( sessionID : string ) : SessionState
	{
		let state = this.sessions.get( sessionID ) ;

		if ( ! state )
		{
			state = { messages : [], seen : new Set(), lastActive : Date.now() } ;
			this.sessions.set( sessionID, state ) ;

			if ( this.sessions.size > MAX_SESSIONS )
			{
				let oldestID : string | null = null ;
				let oldestAt = Infinity ;

				for ( const [ id, candidate ] of this.sessions )
				{
					if ( id == sessionID ) continue ;
					if ( candidate.lastActive < oldestAt )
					{
						oldestAt = candidate.lastActive ;
						oldestID = id ;
					}
				}

				if ( oldestID ) this.evict( oldestID ) ;
			}
		}

		state.lastActive = Date.now() ;
		return state ;
	}

	// Drop a session state. Persist its buffer first when save_on_exit is on;
	// a failed write is logged by writeHandoff and the state is dropped anyway.
	protected evict( sessionID : string ) : void
	{
		const state = this.sessions.get( sessionID ) ;

		if ( state?.messages.length && this.config.save_on_exit )
			this.writeHandoff( `evicted (${ state.messages.length } messages)`, state.messages ) ;

		this.sessions.delete( sessionID ) ;
	}

	// Clear a session's in-memory message buffer (seen ids stay)
	protected flushMessages( state : SessionState ) : void
	{
		state.messages.length = 0 ;
	}

	// True if last buffered message matches role+content (dedup guard)
	protected isDedup( state : SessionState, role : string, content : string ) : boolean
	{
		const last = state.messages[ state.messages.length - 1 ] ;

		return ( !! last && last.role == role && last.content == content ) ;
	}

	// True if message id already tracked in this session's seen set
	protected isAlreadySeen( state : SessionState, msg : MessageLike ) : boolean
	{
		return ( !! msg.id && state.seen.has( msg.id ) ) ;
	}

	// True if message is the injected <handoff-resume> (skip re-capture)
	protected isHandoffResume( msg : MessageLike ) : boolean
	{
		return ( msg.role == "user" && msg.id == RESUME_ID ) ;
	}

	// True if message is a synthetic runtime notice or compaction checkpoint
	protected isRuntimeMessage( msg : MessageLike ) : boolean
	{
		const meta   = msg.metadata ?? {} ;
		const source = typeof meta.source == "string" ? meta.source : "" ;

		return RUNTIME_SOURCES.has( source )
			|| typeof meta.keepID == "string"
			|| meta.recent != null ;
	}

	// True if part is runtime-injected (non-text) — state, not conversation
	protected isRuntime( p : { type : string } ) : boolean
	{
		const is = ( p.type != "text" ) ;

		if ( is )
			log( LOG_LEVEL.DEBUG, `Runtime part: type=${p.type}` ) ;

		return is ;
	}

	// Extract plain text from a model-facing message, stripping runtime parts and noise tags
	protected extractText( message : MessageLike ) : string
	{
		const chunks : string[] = [] ;

		for ( const part of message.content ?? [] )
		{
			if ( this.isRuntime( part ) ) continue ;
			if ( part.text ) chunks.push( part.text ) ;
		}

		let text = chunks.join( "\n" ) ;

		for ( const pattern of FILTER_PATTERNS )
			text = text.replace( pattern, "" ) ;

		return text.trim() ;
	}

	// Extract plain text from a stored session message (user text or assistant parts)
	protected extractStoredText( message : StoredMessage ) : string
	{
		const chunks : string[] = [] ;

		if ( typeof message.text == "string" )
			chunks.push( message.text ) ;

		for ( const part of message.content ?? [] )
		{
			if ( part.type != "text" ) continue ;
			if ( part.text ) chunks.push( part.text ) ;
		}

		let text = chunks.join( "\n" ) ;

		for ( const pattern of FILTER_PATTERNS )
			text = text.replace( pattern, "" ) ;

		return text.trim() ;
	}

	// Parse a .md handoff file into MessageEntry[] (role + content lines)
	protected parseFeedback( content : string ) : MessageEntry[]
	{
		const lines = content.split( "\n" ) ;
		const entries : MessageEntry[] = [] ;

		let current : MessageEntry | null = null ;

		for ( const line of lines )
		{
			const match = line.match( /^\s*-\s*\[(user|assistant)\]\s*(.*)/ ) ;

			if ( match )
			{
				current = { role : match[ 1 ] as MessageEntry[ "role" ], content : match[ 2 ] } ;
				entries.push( current ) ;
			}
			else if ( current )
			{
				current.content += "\n" + line ;
			}
		}

		return entries ;
	}

	// List .md handoff files in dir, sorted
	protected listHandoffFiles( dir : string ) : string[]
	{
		return existsSync( dir )
			? readdirSync( dir ).filter( f => f.endsWith( ".md" ) ).sort()
			: [] ;
	}

	// Delete oldest handoff files beyond max_stored_files (FIFO)
	protected rotateHandoffFiles( dir : string, maxStored : number ) : void
	{
		const files = this.listHandoffFiles( dir ) ;
		const excess = files.length - maxStored ;

		if ( excess <= 0 ) return ;

		files.slice( 0, excess ).forEach( f =>
		{
			try { unlinkSync( join( dir, f ) ); } catch { /* non-fatal */ }
		} );
	}

	// True if role is user or assistant
	protected isValidRole( role : string ) : boolean
	{
		return [ "user", "assistant" ].includes( role ) ;
	}

	// Local timestamp as YYYY-MM-DD-HHMMSSmmm for filenames
	protected fileTimestamp() : string
	{
		const utc    = new Date() ;
		const offset = utc.getTimezoneOffset() ;
		const local  = new Date( utc.getTime() - offset * 60 * 1000 ) ;

		return local.toISOString().slice( 0, 23 ).replace( 'T', '-' ).replace( /[:.]/g, "" ) ;
	}

	// Build the <handoff-resume> XML injected into context
	protected buildInjection( entries : MessageEntry[] ) : string
	{
		const block = entries
			.map( e => `- [${e.role}] ${e.content}` )
			.join( "\n" );

		return (
			"<handoff-resume>\n" +

			"# Generate a handoff summary from the previous session\n" +
			"- The session data is inside the <feedback> tags below\n\n" +

			"# Synthesize the session data on this markdown template:\n" +
			"- **Where we left off**: [last task + current state]\n" +
			"- **Key context**: [files, decisions, constraints]\n" +
			"- **Next step**: [pending work]\n" +
			"- **Blocks**: [blockers or issues]\n" +
			"- **Notes**: [other relevant info]\n\n" +

			"# Handoff feedback block\n" +
			"<feedback>\n" + block + "\n</feedback>\n" +

			"</handoff-resume>"
		);
	}

	// Build .md handoff file content from recent entries
	protected buildFileContent( ts : string, reason : string, entries : MessageEntry[], maxEntries : number ) : string
	{
		const recent = entries.slice( -maxEntries ) ;
		const block = recent.length
			? recent.map( e => `- [${e.role}] ${e.content}` ).join( "\n" )
			: "(no messages captured)" ;

		return (
			`# Handoff — ${ts}\n\n` +
			`## Reason\n${reason}\n\n` +
			`${block}\n`
		);
	}

	// True when save_periodic and the session buffer reached window_size
	protected shouldWritePeriodic( state : SessionState ) : boolean
	{
		return ( this.config.save_periodic && ( state.messages.length >= this.config.window_size ) ) ;
	}

	// Write a .md handoff file (skip if empty), rotate, log. Returns success.
	protected writeHandoff( reason : string, entries : MessageEntry[] ) : boolean
	{
		if ( entries.length <= 0 )
		{
			log( LOG_LEVEL.DEBUG, `Handoff skipped (no messages): ${reason}` ) ;
			return false ;
		}

		try
		{
			const ts = this.fileTimestamp() ;
			let path = join( this.handoffDir, `${ ts }.md` ) ;
			let seq = 1 ;

			// Same millisecond (rapid periodic cycles) must not overwrite.
			while ( existsSync( path ) && seq < 1000 )
				path = join( this.handoffDir, `${ ts }-${ seq ++ }.md` ) ;

			const content = this.buildFileContent( ts, reason, entries, this.config.window_size ) ;

			mkdirSync( this.handoffDir, { recursive : true } ) ;
			writeFileSync( path, content ) ;

			this.rotateHandoffFiles( this.handoffDir, this.config.max_stored_files ) ;

			log( LOG_LEVEL.INFO, `Handoff written: ${reason}: ${path}` ) ;

			return true ;
		}
		catch ( err )
		{
			log( LOG_LEVEL.ERROR, `write failed: ${( err as Error ).message}` ) ;
			return false ;
		}
	}

	// Process exit handler: write every buffered session, then clear
	protected onExit() : void
	{
		if ( this.disposed || ! this.config.save_on_exit ) return ;

		for ( const [ sessionID, state ] of this.sessions )
		{
			try
			{
				this.writeHandoff( `exit (${ state.messages.length } messages)`, state.messages ) ;
				this.flushMessages( state ) ;
			}
			catch { /* non-fatal */ }
		}
	}

	// Load recent handoff files into pendingHandoff (load_on_start)
	protected loadHandoffs() : MessageEntry[] | null
	{
		try
		{
			const files = this.listHandoffFiles( this.handoffDir ) ;
			const loadCount = Math.min( this.config.max_load_files, files.length ) ;

			if ( ! loadCount ) return null ;

			const entries = files.slice( -loadCount )
				.flatMap( f => this.parseFeedback( readFileSync( join( this.handoffDir, f ), "utf8" ) ) )
				.slice( -this.config.window_size ) ;

			log( LOG_LEVEL.INFO, `Handoff loaded: ${loadCount} file(s), ${entries.length} messages` ) ;
			return entries ;
		}
		catch ( err )
		{
			log( LOG_LEVEL.ERROR, `load_on_start load failed: ${( err as Error ).message}` ) ;
			return null ;
		}
	}

	// Fetch the latest conversation message through the session context (idle backfill)
	protected async fetchLastMessage( sessionID : string ) : Promise<MessageEntry | null>
	{
		try
		{
			const result = await this.client.context( { sessionID } ) ;
			const stored = ( Array.isArray( result ) ? result : ( result as { data? : StoredMessage[] } )?.data ) ?? [] ;

			for ( let i = stored.length - 1 ; i >= 0 ; i-- )
			{
				const msg = stored[ i ] as StoredMessage ;

				if ( ! this.isValidRole( msg.type ) ) continue ;

				const text = this.extractStoredText( msg ) ;
				if ( ! text ) continue ;

				return { role : msg.type as MessageEntry[ "role" ], content : text } ;
			}

			return null ;
		}
		catch
		{
			log( LOG_LEVEL.ERROR, `fetchLastMessage failed` ) ;
			return null ;
		}
	}

	// Inject the startup handoff once, into the first session that runs a request
	protected injectHandoff( state : SessionState, output : { messages : MessageLike[] } ) : boolean
	{
		if ( this.injected || this.pendingHandoff == null ) return false ;

		const injection = this.buildInjection( this.pendingHandoff ) ;

		output.messages.unshift( {
			id : RESUME_ID,
			role : "user",
			content : [ { type : "text", text : injection } ],
		} as never ) ;

		log( LOG_LEVEL.INFO, `Handoff injected: ${this.pendingHandoff.length} messages, ${injection.length} bytes` ) ;

		if ( this.config.log_level == "debug" )
		{
			try
			{
				mkdirSync( this.handoffDir, { recursive : true } ) ;
				writeFileSync( join( this.handoffDir, "handoff-resume.txt" ), injection ) ;
				log( LOG_LEVEL.DEBUG, "Handoff resume dump written" ) ;
			}
			catch ( err )
			{
				log( LOG_LEVEL.ERROR, `resume dump failed: ${( err as Error ).message}` ) ;
			}
		}

		state.seen.add( RESUME_ID ) ;
		this.injected = true ;
		this.pendingHandoff = null ;
		this.flushMessages( state ) ;

		return true ;
	}

	// ── Public hooks ──────────────────────────────────────────────────────

	// Store captured messages into the session buffer; flush/rotate when the
	// periodic window is reached, or trim oldest entries when periodic is off.
	public transform( sessionID : string, output : { messages : MessageLike[] } ) : void
	{
		try
		{
			if ( this.disposed ) return ;

			const sid   = sessionID || "unknown" ;
			const state = this.stateFor( sid ) ;

			if ( this.config.load_on_start )
				this.injectHandoff( state, output ) ;

			if ( ! output.messages?.length ) return ;

			for ( const msg of output.messages )
			{
				if ( this.isHandoffResume( msg ) ) continue ;
				if ( this.isAlreadySeen( state, msg ) ) continue ;
				if ( ! this.isValidRole( msg.role ) ) continue ;
				if ( this.isRuntimeMessage( msg ) ) continue ;

				const text = this.extractText( msg ) ;
				if ( ! text ) continue ;

				if ( this.isDedup( state, msg.role, text ) ) continue ;

				state.messages.push( { role : msg.role as MessageEntry[ "role" ], content : text } ) ;

				if ( msg.id ) state.seen.add( msg.id ) ;
			}

			if ( this.shouldWritePeriodic( state ) )
			{
				const reason = `periodic (${ state.messages.length } messages)` ;

				if ( this.writeHandoff( reason, state.messages ) )
					this.flushMessages( state ) ;
			}
			else if ( ! this.config.save_periodic && state.messages.length > this.config.window_size )
			{
				// save_periodic false must still be bounded: keep the newest window.
				state.messages.splice( 0, state.messages.length - this.config.window_size ) ;
			}
		}
		catch ( err )
		{
			log( LOG_LEVEL.ERROR, `context hook: ${( err as Error ).message}` ) ;
		}
	}

	// Session finished model work: backfill its last message into its buffer
	public async handleIdle( sessionID : string ) : Promise<void>
	{
		if ( this.disposed || ! sessionID ) return ;

		try
		{
			const state = this.stateFor( sessionID ) ;
			const last  = await this.fetchLastMessage( sessionID ) ;

			if ( last && ! this.isDedup( state, last.role, last.content ) )
				state.messages.push( last ) ;
		}
		catch ( err )
		{
			log( LOG_LEVEL.ERROR, `idle backfill: ${( err as Error ).message}` ) ;
		}
	}

	// Cleanup: write every buffered session, remove the exit listener
	public dispose() : void
	{
		if ( this.disposed ) return ;

		this.disposed = true ;
		process.removeListener( "exit", this._boundOnExit ) ;

		if ( this.config.save_on_exit )
		{
			for ( const [ sessionID, state ] of this.sessions )
			{
				try
				{
					if ( state.messages.length )
						this.writeHandoff( `dispose (${ state.messages.length } messages)`, state.messages ) ;

					this.flushMessages( state ) ;
				}
				catch { /* non-fatal */ }
			}
		}

		this.sessions.clear() ;
		log( LOG_LEVEL.INFO, "Disposed" ) ;
	}
}

// ─── Plugin ────────────────────────────────────────────────────────────────

// Plugin factory: load config, build AutoHandoff, register hooks
export default Plugin.define( {
	id : "auto-handoff" ,
	async setup( ctx : Context ) : Promise< () => Promise< void > >
	{
		const opts = loadConfig() ;

		if ( ! opts.enabled )
		{
			log( LOG_LEVEL.INFO, "Disabled" ) ;
			return async () => {} ;
		}

		const ah = new AutoHandoff( opts, ctx.location.directory, ctx.session ) ;

		log( LOG_LEVEL.INFO, `Initialized | project: ${ctx.location.directory}` ) ;

		const registrations : Array<{ dispose : () => Promise< void > }> = [] ;

		registrations.push( await ctx.session.hook( "context" , ( event ) =>
		{
			ah.transform( event.sessionID, event as unknown as { messages : MessageLike[] } ) ;
		} ) ) ;

		registrations.push( await ctx.session.hook( "experimental.idle" , ( event ) => ah.handleIdle( event.sessionID ) ) ) ;

		return async () =>
		{
			for ( const registration of registrations )
				await registration.dispose().catch( () => {} ) ;

			ah.dispose() ;
		} ;
	}
} ) ;

// ─── END ──────────────────────────────────────────────────────────────
