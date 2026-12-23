/**
 * AE Mover — Main Application Logic
 *
 * Program Files items (Plug-ins, Scripts, Presets):
 *   → Detect & report only. "Open Folders" button for manual copy.
 *   → CEP cannot write to Program Files (requires Admin).
 *
 * Documents items (User Presets, Templates):
 *   → Auto-copy with backup & skip-duplicates safety.
 *
 * Runs in CEP Node.js environment.
 */

(function () {
    'use strict';

    const fs = require('fs');
    const path = require('path');
    const os = require('os');
    const { execFile } = require('child_process');

    const csInterface = new CSInterface();

    // ── Custom Confirm / Alert Modal ─────────────────────────
    function showConfirm(message) {
        return showModal(message, false);
    }

    function showAlert(message) {
        return showModal(message, true);
    }

    function showModal(message, alertOnly) {
        return new Promise(function (resolve) {
            const overlay = document.getElementById('confirm-modal');
            const body = document.getElementById('confirm-modal-body');
            const btnOk = document.getElementById('confirm-modal-ok');
            const btnCancel = document.getElementById('confirm-modal-cancel');
            body.textContent = message;
            btnCancel.style.display = alertOnly ? 'none' : '';
            overlay.classList.add('visible');
            function cleanup(result) {
                overlay.classList.remove('visible');
                btnCancel.style.display = '';
                btnOk.removeEventListener('click', onOk);
                btnCancel.removeEventListener('click', onCancel);
                resolve(result);
            }
            function onOk() { cleanup(true); }
            function onCancel() { cleanup(false); }
            btnOk.addEventListener('click', onOk);
            btnCancel.addEventListener('click', onCancel);
        });
    }

    // ── State ──────────────────────────────────────────────
    let detectedVersions = [];
    let sourceVersion = null;
    let targetVersion = null;
    let scanResult = null;
    let isMigrating = false;

    // ── Constants ──────────────────────────────────────────

    // Default Adobe plugin folders — ship with AE, do NOT report
    const DEFAULT_PLUGIN_FOLDERS = new Set([
        '(adobepsl)', 'cineware by maxon', 'effects', 'extensions', 'format', 'keyframe'
    ]);

    // Default preset folders that ship with AE
    const DEFAULT_PRESET_FOLDERS = new Set([
        'adobe express', 'backgrounds', 'behaviors', 'image - creative',
        'image - special effects', 'image - utilities', 'legacy', 'shapes',
        'sound effects', 'synthetics', 'text', 'transitions - dissolves',
        'transitions - movement', 'transitions - wipes'
    ]);

    // Default scripts that ship with AE
    const DEFAULT_SCRIPTS = new Set([
        'about the scriptui panels folder.txt',
        'create nulls from paths.jsx',
        'vr comp editor.jsx'
    ]);

    // Files the operating system leaves in folders
    const IGNORED_FILES = new Set(['desktop.ini', 'thumbs.db', '.ds_store']);

    const isWindows = os.platform() === 'win32';
    const AE_FOLDER_PATTERN = /^(?:Adobe )?After Effects(?:\s+CC)?\s+(20\d{2})$/i;

    // ── Path Helpers ───────────────────────────────────────

    function isDir(p) {
        try { return !!p && fs.statSync(p).isDirectory(); } catch (e) { return false; }
    }

    function listDirs(dirPath) {
        let entries;
        try { entries = fs.readdirSync(dirPath); } catch (e) { return []; }
        return entries.filter(function (entry) { return isDir(path.join(dirPath, entry)); });
    }

    function uniquePaths(paths) {
        const seen = new Set();
        return paths.filter(function (p) {
            const norm = path.normalize(p).replace(/[\\/]+$/, '').toLowerCase();
            if (seen.has(norm)) return false;
            seen.add(norm);
            return true;
        });
    }

    function getProgramFilesDirs() {
        if (!isWindows) return ['/Applications'];
        const candidates = [];
        if (process.env['ProgramFiles']) candidates.push(process.env['ProgramFiles']);
        candidates.push('C:\\Program Files');
        candidates.push('D:\\Program Files');
        return uniquePaths(candidates).filter(isDir);
    }

    // The Documents folder the system uses now (it may be redirected, e.g. to OneDrive)
    function getSystemDocumentsDir() {
        try {
            const dir = csInterface.getSystemPath(SystemPath.MY_DOCUMENTS);
            return isDir(dir) ? path.normalize(dir) : null;
        } catch (e) {
            return null;
        }
    }

    // Every Documents folder that may hold After Effects data, the current one first.
    // Turning OneDrive backup on or off moves the folder and can leave older versions behind.
    function getDocumentsDirs() {
        const dirs = [];
        const systemDir = getSystemDocumentsDir();
        if (systemDir) dirs.push(systemDir);

        ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'].forEach(function (name) {
            const root = process.env[name];
            if (!root) return;
            // The name of the folder is localized, so look for the one with After Effects folders
            listDirs(root).forEach(function (entry) {
                const dir = path.join(root, entry);
                const hasAe = listDirs(path.join(dir, 'Adobe')).some(function (n) { return AE_FOLDER_PATTERN.test(n); });
                if (hasAe) dirs.push(dir);
            });
        });

        dirs.push(path.join(os.homedir(), 'Documents'));
        return uniquePaths(dirs).filter(isDir);
    }

    function getVersionPaths(version, isSource) {
        const sf = version.supportFilesDir;
        const dd = isSource ? version.sourceDocsDir : version.docsDir;
        return {
            pluginsDir: sf ? path.join(sf, 'Plug-ins') : null,
            scriptsDir: sf ? path.join(sf, 'Scripts', 'ScriptUI Panels') : null,
            presetsDir: sf ? path.join(sf, 'Presets') : null,
            userPresetsDir: path.join(dd, 'User Presets'),
            templatesDir: path.join(dd, 'Templates'),
        };
    }

    // Returns false if there is no such folder
    function openFolder(folderPath) {
        if (!isDir(folderPath)) return false;
        // execFile: the path is passed as it is, not as part of a command line.
        // Explorer returns an error code even when the folder opened, so the result is ignored.
        const ignore = function () { };
        if (isWindows) execFile('explorer.exe', [folderPath.replace(/\//g, '\\')], ignore);
        else execFile('open', [folderPath], ignore);
        return true;
    }

    // ── Version Detection ──────────────────────────────────

    // year → { installDir, supportFilesDir }
    function findInstalls() {
        const installs = {};
        getProgramFilesDirs().forEach(function (base) {
            const root = isWindows ? path.join(base, 'Adobe') : base;
            listDirs(root).forEach(function (entry) {
                const match = entry.match(AE_FOLDER_PATTERN);
                if (!match || installs[match[1]]) return;
                const installDir = path.join(root, entry);
                // Windows keeps Plug-ins, Presets and Scripts in "Support Files",
                // macOS keeps them next to the application.
                const supportFilesDir = isWindows ? path.join(installDir, 'Support Files') : installDir;
                // Uninstalling can leave an empty folder behind: the real one may be on another drive
                if (!isDir(supportFilesDir)) return;
                installs[match[1]] = { installDir: installDir, supportFilesDir: supportFilesDir };
            });
        });
        return installs;
    }

    // year → folder in Documents/Adobe. AE 2022 - 2027 were each seen to use a folder with
    // their year in the name, so nothing is ever copied into "After Effects" (no year).
    function findDocsFolders() {
        const folders = {};
        getDocumentsDirs().forEach(function (docs) {
            const adobeDocs = path.join(docs, 'Adobe');
            listDirs(adobeDocs).forEach(function (entry) {
                const match = entry.match(AE_FOLDER_PATTERN);
                if (match && !folders[match[1]]) folders[match[1]] = path.join(adobeDocs, entry);
            });
        });
        return folders;
    }

    // "After Effects" (no year), if it holds something to migrate
    function findSharedDocsFolder() {
        const found = getDocumentsDirs().map(function (docs) {
            return path.join(docs, 'Adobe', 'After Effects');
        }).filter(function (dir) {
            return isDir(path.join(dir, 'User Presets')) || isDir(path.join(dir, 'Templates'));
        });
        return found[0] || null;
    }

    // Years with a settings folder
    function findSettingsYears() {
        const appDataDir = isWindows
            ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Adobe', 'After Effects')
            : path.join(os.homedir(), 'Library', 'Preferences', 'Adobe', 'After Effects');
        const majorToYear = { 15: '2018', 16: '2019', 17: '2020', 18: '2021' };
        const years = [];
        listDirs(appDataDir).forEach(function (entry) {
            const match = entry.match(/^(\d+)\.\d/);
            if (!match) return;
            const major = parseInt(match[1], 10);
            years.push(majorToYear[major] || (major + 2000).toString());
        });
        return years;
    }

    function detectVersions() {
        const installs = findInstalls();
        const docsFolders = findDocsFolders();
        const years = Array.from(new Set(
            Object.keys(installs).concat(Object.keys(docsFolders), findSettingsYears())
        )).sort();

        // A version that has never been started has no folder in Documents yet. It goes into the
        // current Documents folder or, if that is unknown, next to the newest folder there is.
        const sharedDocsDir = findSharedDocsFolder();
        const newest = Object.keys(docsFolders).sort().pop();
        const systemDir = getSystemDocumentsDir();
        const newDocsRoot = systemDir ? path.join(systemDir, 'Adobe')
            : newest ? path.dirname(docsFolders[newest])
            : path.join(os.homedir(), 'Documents', 'Adobe');

        return years.map(function (year) {
            const yearNum = parseInt(year, 10);
            const majorVersion = yearNum <= 2021 ? yearNum - 2003 : yearNum - 2000;
            const install = installs[year] || { installDir: null, supportFilesDir: null };
            const docsDir = docsFolders[year] ||
                path.join(newDocsRoot, 'After Effects ' + (yearNum <= 2019 ? 'CC ' : '') + year);
            return {
                year: year,
                installDir: install.installDir,
                supportFilesDir: install.supportFilesDir,
                docsDir: docsDir,
                // Read from here when this version is the source
                sourceDocsDir: docsFolders[year] || sharedDocsDir || docsDir,
                hasDocs: !!docsFolders[year],
                majorVersion: majorVersion,
                label: 'After Effects ' + year + ' (v' + majorVersion + '.x)'
            };
        });
    }

    // ── File Scanning ──────────────────────────────────────

    // Calls back once for each real folder, so that a link to a parent folder does not loop
    function createLinkGuard() {
        const seen = new Set();
        return function (dirPath) {
            const real = fs.realpathSync(dirPath);
            if (seen.has(real)) return false;
            seen.add(real);
            return true;
        };
    }

    function scanDirectory(dirPath) {
        const result = { files: [], subfolderCount: 0 };
        if (!isDir(dirPath)) return result;
        const isNew = createLinkGuard();

        function walk(currentDir, relativeBase) {
            let entries;
            try {
                if (!isNew(currentDir)) return;
                entries = fs.readdirSync(currentDir);
            } catch (e) { return; }

            entries.forEach(function (entry) {
                if (IGNORED_FILES.has(entry.toLowerCase())) return;
                const fullPath = path.join(currentDir, entry);
                const relativePath = relativeBase ? path.join(relativeBase, entry) : entry;
                try {
                    const stat = fs.statSync(fullPath);
                    if (stat.isDirectory()) {
                        if (relativeBase === '') result.subfolderCount++;
                        walk(fullPath, relativePath);
                    } else if (stat.isFile()) {
                        result.files.push({ relativePath, fullPath, size: stat.size });
                    }
                } catch (e) { /* skip */ }
            });
        }

        walk(dirPath, '');
        return result;
    }

    // Scans the folders and the loose files of dirPath, without the ones that ship with AE
    function scanThirdParty(dirPath, defaultFolders, defaultFiles) {
        const result = { files: [], subfolderCount: 0, folders: [] };
        let entries;
        try { entries = fs.readdirSync(dirPath); } catch (e) { return result; }

        entries.forEach(function (entry) {
            const name = entry.toLowerCase();
            if (IGNORED_FILES.has(name)) return;
            const fullPath = path.join(dirPath, entry);
            try {
                const stat = fs.statSync(fullPath);
                if (stat.isDirectory()) {
                    if (defaultFolders.has(name)) return;
                    result.folders.push(entry);
                    result.subfolderCount++;
                    scanDirectory(fullPath).files.forEach(function (f) {
                        result.files.push({
                            relativePath: path.join(entry, f.relativePath),
                            fullPath: f.fullPath, size: f.size
                        });
                    });
                } else if (stat.isFile() && !defaultFiles.has(name)) {
                    result.files.push({ relativePath: entry, fullPath, size: stat.size });
                }
            } catch (e) { /* skip */ }
        });

        return result;
    }

    function computeMissing(sourceItems, targetDir) {
        const missing = [];
        const existing = [];

        sourceItems.files.forEach(function (file) {
            const exists = !!targetDir && fs.existsSync(path.join(targetDir, file.relativePath));
            (exists ? existing : missing).push(file);
        });

        return { missing, existing };
    }

    // The folders and the loose files, directly in the category folder, that the files belong to
    function topLevelItems(files) {
        const folders = new Set();
        const loose = [];
        files.forEach(function (file) {
            const parts = file.relativePath.split(/[\\/]/);
            if (parts.length > 1) folders.add(parts[0]);
            else loose.push(parts[0]);
        });
        return { folders: Array.from(folders), loose: loose };
    }

    function scanSource(version) {
        const paths = getVersionPaths(version, true);
        const none = new Set();
        const scripts = scanThirdParty(paths.scriptsDir, none, DEFAULT_SCRIPTS);
        delete scripts.folders;    // the row shows the number of subfolders, not their names
        return {
            plugins: scanThirdParty(paths.pluginsDir, DEFAULT_PLUGIN_FOLDERS, none),
            scripts: scripts,
            presets: scanThirdParty(paths.presetsDir, DEFAULT_PRESET_FOLDERS, none),
            userPresets: scanDirectory(paths.userPresetsDir),
            templates: scanDirectory(paths.templatesDir),
            get totalFiles() {
                return this.plugins.files.length + this.scripts.files.length +
                    this.presets.files.length + this.userPresets.files.length +
                    this.templates.files.length;
            }
        };
    }

    // ── Backup & Copy (Documents items only) ───────────────

    function createBackup(dirPath) {
        const now = new Date();
        const ts = now.getFullYear().toString() +
            pad2(now.getMonth() + 1) + pad2(now.getDate()) + '_' +
            pad2(now.getHours()) + pad2(now.getMinutes()) + pad2(now.getSeconds());
        const base = dirPath + '_backup_' + ts;
        let backupPath = base;
        for (let n = 2; fs.existsSync(backupPath); n++) backupPath = base + '_' + n;
        try {
            copyDirectoryRecursive(dirPath, backupPath, createLinkGuard());
            return { success: true, backupPath };
        } catch (e) {
            return { success: false, error: e.message };
        }
    }

    function pad2(n) { return n < 10 ? '0' + n : '' + n; }

    function copyDirectoryRecursive(src, dest, isNew) {
        if (!isNew(src)) return;
        if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
        fs.readdirSync(src).forEach(function (entry) {
            const s = path.join(src, entry), d = path.join(dest, entry);
            if (fs.statSync(s).isDirectory()) copyDirectoryRecursive(s, d, isNew);
            else fs.copyFileSync(s, d);
        });
    }

    function copyFiles(files, targetBaseDir) {
        const result = { copied: 0, skipped: [], errors: [] };
        files.forEach(function (file) {
            const destPath = path.join(targetBaseDir, file.relativePath);
            const destDir = path.dirname(destPath);
            // Copied under another name first: a copy that stops halfway must not look like
            // a finished file the next time.
            const tempPath = destPath + '.aemover-part';
            try {
                if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
                if (fs.existsSync(destPath)) { result.skipped.push(file.relativePath); return; }
                fs.copyFileSync(file.fullPath, tempPath);
                fs.renameSync(tempPath, destPath);
                result.copied++;
            } catch (e) {
                try { fs.unlinkSync(tempPath); } catch (e2) { /* was not created */ }
                result.errors.push(file.relativePath + ' \u2014 ' + e.message);
            }
        });
        return result;
    }

    // ── Migration ──────────────────────────────────────────

    const PROGRAM_CATEGORIES = [
        { id: 'plugins', dir: 'pluginsDir', header: 'log.pluginsHeader', allExist: 'log.allPluginsExist' },
        { id: 'scripts', dir: 'scriptsDir', header: 'log.scriptsHeader', allExist: 'log.allScriptsExist' },
        { id: 'presets', dir: 'presetsDir', header: 'log.presetsHeader', allExist: 'log.allPresetsExist' }
    ];
    const DOCS_CATEGORIES = [
        { id: 'userPresets', dir: 'userPresetsDir' },
        { id: 'templates', dir: 'templatesDir' }
    ];

    async function executeMigration() {
        if (isMigrating || !sourceVersion || !targetVersion || !scanResult) return;
        isMigrating = true;
        updateMigrateButton();
        try {
            // The run keeps to these three, whatever is selected in the panel by the time it goes on
            await runMigration(sourceVersion, targetVersion, scanResult);
        } catch (e) {
            log('', 'info');
            log(t('log.failed', e.message), 'error');
        } finally {
            isMigrating = false;
            updateMigrateButton();
        }
    }

    async function runMigration(source, target, scan) {
        const isChecked = function (cat) {
            const el = document.getElementById('chk-' + cat.id);
            return el && el.checked && scan[cat.id].files.length > 0;
        };
        const programCats = PROGRAM_CATEGORIES.filter(isChecked);
        const docsCats = DOCS_CATEGORIES.filter(isChecked);

        if (programCats.length === 0 && docsCats.length === 0) {
            log(t('migrate.noCategories'), 'warning');
            return;
        }

        // Build confirmation message
        const names = function (cats) { return cats.map(function (c) { return t('cat.' + c.id); }).join(', '); };
        let msg = source.label + ' \u2192 ' + target.label + '\n\n';
        if (programCats.length > 0) {
            msg += t('confirm.reportLabel', names(programCats)) + '\n' + t('confirm.reportDesc') + '\n\n';
        }
        if (docsCats.length > 0) {
            msg += t('confirm.autoCopyLabel', names(docsCats)) + '\n' + t('confirm.autoCopyDesc') + '\n';
        }
        msg += '\n' + t('confirm.proceed');
        if (!(await showConfirm(msg))) return;

        clearLog();
        log(source.label + ' \u2192 ' + target.label, 'info');

        const sourcePaths = getVersionPaths(source, true);
        const targetPaths = getVersionPaths(target);

        if (programCats.length > 0) await reportProgramItems(programCats, scan, sourcePaths, targetPaths);

        let errorCount = 0;
        if (docsCats.length > 0) {
            errorCount = await copyDocsItems(docsCats, scan, target, targetPaths);
            if (errorCount < 0) return;    // no backup, nothing was copied
        }

        log('', 'info');
        log('\u2550'.repeat(44), 'info');
        if (errorCount > 0) log(t('log.doneWithErrors', errorCount), 'warning');
        else log(t('log.done'), 'success');
    }

    function logSectionHeader(text) {
        log('', 'info');
        log('\u2550'.repeat(44), 'info');
        log(text, 'info');
        log('\u2550'.repeat(44), 'info');
    }

    // PART 1: Program Files — report, and open the folders that something is missing from
    async function reportProgramItems(cats, scan, sourcePaths, targetPaths) {
        logSectionHeader(t('log.reportHeader'));

        const foldersToOpen = [];
        let missingPlugins = false;

        cats.forEach(function (cat) {
            const diff = computeMissing(scan[cat.id], targetPaths[cat.dir]);
            log('', 'info');
            log(t(cat.header), 'info');

            if (diff.missing.length > 0) {
                const top = topLevelItems(diff.missing);
                top.folders.map(function (n) { return n + '/'; }).concat(top.loose).forEach(function (name) {
                    log('  \u2717 ' + t('log.missingInTarget', name), 'error');
                });
                log('  ' + (top.loose.length === 0
                    ? t('log.filesNeedCopying', diff.missing.length, top.folders.length)
                    : t('log.filesNeedCopyingSimple', diff.missing.length)), 'warning');
                if (cat.id === 'plugins') missingPlugins = true;
                foldersToOpen.push({ dir: sourcePaths[cat.dir], isTarget: false });
                if (targetPaths[cat.dir]) foldersToOpen.push({ dir: targetPaths[cat.dir], isTarget: true });
            } else {
                log('  ' + t(cat.allExist), 'success');
            }
            if (diff.existing.length > 0) {
                log('  ' + t('log.filesAlreadyPresent', diff.existing.length), 'success');
            }
        });

        if (missingPlugins) {
            log('', 'info');
            log('\u2500'.repeat(44), 'info');
            log(t('log.aexWarning'), 'warning');
            log(t('log.aexAdvice'), 'warning');
            log('\u2500'.repeat(44), 'info');
        }

        if (foldersToOpen.length === 0) return;

        log('', 'info');
        log(t('log.openingFolders'), 'info');
        for (let i = 0; i < foldersToOpen.length; i++) {
            const folder = foldersToOpen[i];
            if (folder.isTarget && !fs.existsSync(folder.dir)) {
                try { fs.mkdirSync(folder.dir, { recursive: true }); } catch (e) { /* needs admin */ }
            }
            if (openFolder(folder.dir)) log(t('log.openedFolders', shortenPath(folder.dir)), 'success');
            else log(t('log.openFailed', shortenPath(folder.dir)), 'error');
            await wait(400);
        }

        await wait(200);
        await showAlert(t('alert.manualCopyTitle') + '\n\n' + t('alert.manualCopyBody'));
    }

    // PART 2: Documents — copy what is missing, after a backup.
    // Returns the number of files that failed, or -1 if a backup failed.
    async function copyDocsItems(cats, scan, target, targetPaths) {
        logSectionHeader(t('log.autoCopyHeader'));
        await wait(50);

        const jobs = cats.map(function (cat) {
            return { cat: cat, dir: targetPaths[cat.dir], diff: computeMissing(scan[cat.id], targetPaths[cat.dir]) };
        });

        // Backup, only where something is going to change
        for (let i = 0; i < jobs.length; i++) {
            const job = jobs[i];
            if (job.diff.missing.length === 0 || !isDir(job.dir)) continue;
            const backup = createBackup(job.dir);
            if (!backup.success) {
                log(t('log.backupFailed', backup.error), 'error');
                return -1;
            }
            log(t('log.backupSuccess', t('cat.' + job.cat.id), shortenPath(backup.backupPath)), 'success');
        }

        await wait(50);

        // Copy
        const isNewFolder = !isDir(target.docsDir);
        let totalCopied = 0, totalSkipped = 0, totalErrors = 0;
        jobs.forEach(function (job) {
            const r = copyFiles(job.diff.missing, job.dir);
            const skipped = job.diff.existing.map(function (f) { return f.relativePath; }).concat(r.skipped);
            totalCopied += r.copied; totalSkipped += skipped.length; totalErrors += r.errors.length;

            const text = t('log.copyResult', t('cat.' + job.cat.id), r.copied, scan[job.cat.id].files.length);
            if (r.errors.length > 0) log(text.replace('\u2713', '\u26A0'), 'warning');
            else log(text, 'success');
            skipped.forEach(function (f) { log(t('log.skipped', path.basename(f)), 'warning'); });
            r.errors.forEach(function (e) { log('  \u2717 ' + e, 'error'); });
        });
        if (isNewFolder && isDir(target.docsDir)) {
            log(t('log.folderCreated', shortenPath(target.docsDir)), 'info');
        }

        log('', 'info');
        log(t('log.autoCopyDone', totalCopied, totalSkipped, totalErrors),
            totalErrors > 0 ? 'warning' : 'success');
        return totalErrors;
    }

    function wait(ms) {
        return new Promise(function (r) { setTimeout(r, ms); });
    }

    // ── Open Folders ───────────────────────────────────────

    function openBothFolders(category) {
        if (!sourceVersion || !targetVersion) return;
        const sp = getVersionPaths(sourceVersion, true);
        const tp = getVersionPaths(targetVersion);

        const dirMap = {
            plugins: ['pluginsDir', 'pluginsDir'],
            scripts: ['scriptsDir', 'scriptsDir'],
            presets: ['presetsDir', 'presetsDir']
        };

        const keys = dirMap[category];
        if (!keys) return;

        const sourceDir = sp[keys[0]];
        const targetDir = tp[keys[1]];

        if (sourceDir) openFolder(sourceDir);
        setTimeout(function () {
            if (targetDir) {
                if (!fs.existsSync(targetDir)) {
                    try { fs.mkdirSync(targetDir, { recursive: true }); } catch (e) { /* */ }
                }
                openFolder(targetDir);
            }
        }, 300);
    }

    // Expose to HTML onclick
    window.openBothFolders = openBothFolders;

    // ── UI Helpers ─────────────────────────────────────────

    function shortenPath(p) {
        const parts = p.replace(/\\/g, '/').split('/');
        return parts.length > 4 ? '.../' + parts.slice(-4).join('/') : p;
    }

    function populateDropdowns() {
        detectedVersions = detectVersions();
        const sourceSelect = document.getElementById('source-select');
        const targetSelect = document.getElementById('target-select');

        // A refresh starts over: nothing from the previous list stays selected
        sourceVersion = null;
        targetVersion = null;

        sourceSelect.innerHTML = '<option value="">' + t('dd.selectSource') + '</option>';
        targetSelect.innerHTML = '<option value="">' + t('dd.selectTarget') + '</option>';

        if (detectedVersions.length === 0) {
            sourceSelect.innerHTML = '<option value="">' + t('dd.noVersions') + '</option>';
            targetSelect.innerHTML = '<option value="">' + t('dd.noVersions') + '</option>';
            updateScanResults();
            return;
        }

        detectedVersions.forEach(function (v, i) {
            sourceSelect.appendChild(makeOpt(i, v.label));
            targetSelect.appendChild(makeOpt(i, v.label));
        });

        if (detectedVersions.length >= 2) {
            sourceSelect.value = detectedVersions.length - 2;
            targetSelect.value = detectedVersions.length - 1;
        }
        onSourceChange();
        onTargetChange();
    }

    function makeOpt(value, text) {
        const o = document.createElement('option');
        o.value = value; o.textContent = text;
        return o;
    }

    function onSourceChange() {
        const idx = document.getElementById('source-select').value;
        sourceVersion = idx !== '' ? detectedVersions[parseInt(idx)] : null;
        updateScanResults();
    }

    function onTargetChange() {
        const idx = document.getElementById('target-select').value;
        targetVersion = idx !== '' ? detectedVersions[parseInt(idx)] : null;
        validateSelection();
    }

    function validateSelection() {
        const btn = document.getElementById('btn-migrate');
        const warning = document.getElementById('selection-warning');

        if (sourceVersion && targetVersion && sourceVersion.year === targetVersion.year) {
            warning.textContent = t('warn.sameVersion');
            warning.style.display = 'block';
            btn.disabled = true;
        } else {
            warning.style.display = 'none';
            btn.disabled = isMigrating || !(sourceVersion && targetVersion && scanResult && scanResult.totalFiles > 0);
        }

        document.querySelectorAll('.btn-open-folders').forEach(function (btn) {
            btn.style.display = (sourceVersion && targetVersion &&
                sourceVersion.year !== targetVersion.year) ? 'inline-block' : 'none';
        });
    }

    function updateScanResults() {
        const container = document.getElementById('scan-results');

        if (!sourceVersion) {
            container.style.display = 'none';
            scanResult = null;
            validateSelection();
            return;
        }

        scanResult = scanSource(sourceVersion);
        container.style.display = 'block';

        updateCategoryRow('plugins', scanResult.plugins);
        updateCategoryRow('scripts', scanResult.scripts);
        updateCategoryRow('presets', scanResult.presets);
        updateCategoryRow('userPresets', scanResult.userPresets);
        updateCategoryRow('templates', scanResult.templates);

        document.getElementById('total-files').textContent = t('count.totalFiles', scanResult.totalFiles);
        validateSelection();
    }

    function updateCategoryRow(id, data) {
        const row = document.getElementById('row-' + id);
        const chk = document.getElementById('chk-' + id);
        const countEl = document.getElementById('count-' + id);
        const detailEl = document.getElementById('detail-' + id);

        const count = data.files.length;
        chk.checked = count > 0;
        chk.disabled = count === 0;
        countEl.textContent = t('count.files', count);
        row.style.opacity = count > 0 ? '1' : '0.4';

        if (detailEl) {
            if (data.folders && data.folders.length > 0) {
                detailEl.textContent = data.folders.join(', ');
            } else if (data.subfolderCount > 0) {
                detailEl.textContent = t('count.subfolders', data.subfolderCount);
            } else {
                detailEl.textContent = '';
            }
        }
    }

    function updateMigrateButton() {
        const btn = document.getElementById('btn-migrate');
        ['source-select', 'target-select', 'btn-refresh'].forEach(function (id) {
            document.getElementById(id).disabled = isMigrating;
        });
        if (isMigrating) {
            btn.disabled = true;
            btn.textContent = t('btn.working');
        } else {
            btn.textContent = t('btn.migrate');
            validateSelection();
        }
    }

    // ── Logging ────────────────────────────────────────────

    function log(message, type) {
        const logEl = document.getElementById('log-content');
        const ph = logEl.querySelector('.log-placeholder');
        if (ph) ph.remove();
        const line = document.createElement('div');
        line.className = 'log-line log-' + (type || 'info');
        line.textContent = message;
        logEl.appendChild(line);
        logEl.scrollTop = logEl.scrollHeight;
    }

    function clearLog() {
        document.getElementById('log-content').innerHTML = '';
    }

    // ── Init ───────────────────────────────────────────────

    function init() {
        // Apply i18n to static HTML elements
        if (typeof applyLocale === 'function') applyLocale();

        populateDropdowns();

        // Debug: show detected paths and versions in log
        const pfDirs = getProgramFilesDirs();
        log(t('log.scanPaths', pfDirs.length > 0 ? pfDirs.join(', ') : t('log.scanPathsNone')), 'info');
        log(t('log.documents', getDocumentsDirs().join(', ') || t('log.scanPathsNone')), 'info');
        log(t('log.detectedVersions', detectedVersions.length), 'info');
        detectedVersions.forEach(function (v) {
            const parts = [];
            if (v.supportFilesDir) parts.push('PF');
            if (v.hasDocs) parts.push('Docs');
            log('  ' + v.label + ' [' + parts.join('+') + ']', 'info');
        });

        document.getElementById('source-select').addEventListener('change', function () { onSourceChange(); onTargetChange(); });
        document.getElementById('target-select').addEventListener('change', function () { onTargetChange(); });
        document.getElementById('btn-migrate').addEventListener('click', function () { executeMigration(); });
        document.getElementById('btn-refresh').addEventListener('click', function () { populateDropdowns(); clearLog(); log(t('log.refreshed'), 'info'); });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
