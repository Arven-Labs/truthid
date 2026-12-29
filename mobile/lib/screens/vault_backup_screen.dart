import 'dart:typed_data';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';

import '../services/vault_repository.dart';
import '../theme.dart';
import '../l10n/l10n_extensions.dart';

// Backup criptografado exportável do vault inteiro (item 4 do roadmap
// pós-Fase 14) — mirror do "Backup" no Desktop (VaultBackup.tsx). Cifrado com
// uma senha de exportação separada (PBKDF2+AES-256-GCM, ver
// BackupCipherService), não a vault key derivada do pareamento — restaurar
// não deve exigir re-parear com o Desktop. Disponível independente de
// canWriteVault (ver vault_screen.dart) — mesmo device só-leitura pode fazer
// backup do que já vê.
class VaultBackupScreen extends StatefulWidget {
  final VaultRepository? repository;

  const VaultBackupScreen({super.key, this.repository});

  @override
  State<VaultBackupScreen> createState() => _VaultBackupScreenState();
}

class _VaultBackupScreenState extends State<VaultBackupScreen> {
  late final VaultRepository _repository;

  final _exportPasswordCtrl = TextEditingController();
  final _exportPasswordConfirmCtrl = TextEditingController();
  bool _exporting = false;
  String? _exportError;
  bool _exportDone = false;

  Uint8List? _pickedFileBytes;
  String? _pickedFileName;
  final _importPasswordCtrl = TextEditingController();
  bool _importing = false;
  String? _importError;
  bool _importDone = false;

  @override
  void initState() {
    super.initState();
    _repository = widget.repository ?? VaultRepository();
  }

  @override
  void dispose() {
    _exportPasswordCtrl.dispose();
    _exportPasswordConfirmCtrl.dispose();
    _importPasswordCtrl.dispose();
    super.dispose();
  }

  bool get _exportInvalid =>
      _exportPasswordCtrl.text.trim().isEmpty ||
      _exportPasswordCtrl.text != _exportPasswordConfirmCtrl.text;

  Future<void> _export() async {
    setState(() {
      _exportError = null;
      _exporting = true;
      _exportDone = false;
    });
    try {
      final blob = await _repository.exportBackup(_exportPasswordCtrl.text);
      final path = await FilePicker.platform.saveFile(
        fileName: 'vault-backup.truthid-backup',
        type: FileType.custom,
        allowedExtensions: ['truthid-backup'],
        bytes: blob,
      );
      if (path == null) {
        // Usuário cancelou o diálogo.
        setState(() => _exporting = false);
        return;
      }
      _exportPasswordCtrl.clear();
      _exportPasswordConfirmCtrl.clear();
      setState(() {
        _exporting = false;
        _exportDone = true;
      });
    } catch (e) {
      setState(() {
        _exportError = '$e';
        _exporting = false;
      });
    }
  }

  Future<void> _pickFile() async {
    final result = await FilePicker.platform.pickFiles(
      type: FileType.custom,
      allowedExtensions: ['truthid-backup'],
      withData: true,
    );
    if (result == null || result.files.isEmpty) return;
    setState(() {
      _pickedFileBytes = result.files.single.bytes;
      _pickedFileName = result.files.single.name;
      _importDone = false;
      _importError = null;
    });
  }

  Future<void> _import() async {
    if (_pickedFileBytes == null || _importPasswordCtrl.text.trim().isEmpty) return;

    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(context.l10n.vaultBackupScreenImportConfirmTitle),
        content: Text(context.l10n.vaultBackupScreenImportConfirmBody),
        actions: [
          TextButton(
              onPressed: () => Navigator.of(ctx).pop(false),
              child: Text(context.l10n.vaultBackupScreenCancelButton)),
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(true),
            child: Text(context.l10n.vaultBackupScreenImportConfirmButton,
                style: const TextStyle(color: AppColors.danger)),
          ),
        ],
      ),
    );
    if (confirmed != true) return;

    setState(() {
      _importError = null;
      _importing = true;
      _importDone = false;
    });
    try {
      final restored = await _restore();
      // A tela pode ter sido fechada durante o restore.
      if (!mounted) return;
      if (!restored) {
        setState(() => _importing = false);
        return;
      }
      _importPasswordCtrl.clear();
      setState(() {
        _importing = false;
        _importDone = true;
        _pickedFileBytes = null;
        _pickedFileName = null;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _importError = '$e';
        _importing = false;
      });
    }
  }

  /// Restaura o arquivo escolhido. Se há cartão que não decifra, pergunta antes
  /// de restaurar com número e CVV vazios (P168). `false` = a pessoa desistiu e
  /// nada foi gravado.
  Future<bool> _restore() async {
    final bytes = _pickedFileBytes!;
    final password = _importPasswordCtrl.text;
    try {
      await _repository.importBackup(bytes, password,
          blankUnreadableCards: false);
      return true;
    } on UnreadableBackupCardsException {
      if (!mounted) return false;
      final accepted = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: Text(context.l10n.vaultBackupScreenBlankCardsTitle),
          content: SingleChildScrollView(
              child: Text(context.l10n.vaultBackupScreenBlankCardsBody)),
          actions: [
            TextButton(
                onPressed: () => Navigator.of(ctx).pop(false),
                child: Text(context.l10n.vaultBackupScreenCancelButton)),
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(true),
              child: Text(context.l10n.vaultBackupScreenBlankCardsConfirmButton,
                  style: const TextStyle(color: AppColors.danger)),
            ),
          ],
        ),
      );
      if (accepted != true) return false;
      await _repository.importBackup(bytes, password,
          blankUnreadableCards: true);
      return true;
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(context.l10n.vaultBackupScreenTitle)),
      body: Padding(
        padding: const EdgeInsets.all(24),
        child: ListView(
          children: [
            Text(
              context.l10n.vaultBackupScreenIntro,
              style: const TextStyle(color: AppColors.textMuted, fontSize: 13),
            ),
            const SizedBox(height: 24),

            Text(context.l10n.vaultBackupScreenExportSectionTitle,
                style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 16)),
            const SizedBox(height: 8),
            TextField(
              controller: _exportPasswordCtrl,
              obscureText: true,
              decoration: InputDecoration(
                  labelText: context.l10n.vaultBackupScreenExportPasswordLabel),
              onChanged: (_) => setState(() {}),
            ),
            const SizedBox(height: 8),
            TextField(
              controller: _exportPasswordConfirmCtrl,
              obscureText: true,
              decoration: InputDecoration(
                  labelText: context.l10n.vaultBackupScreenConfirmPasswordLabel),
              onChanged: (_) => setState(() {}),
            ),
            if (_exportError != null)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(_exportError!, style: const TextStyle(color: AppColors.danger)),
              ),
            if (_exportDone)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(context.l10n.vaultBackupScreenExportSuccess,
                    style: const TextStyle(color: AppColors.textMuted)),
              ),
            const SizedBox(height: 12),
            ElevatedButton(
              onPressed: (_exportInvalid || _exporting) ? null : _export,
              style: ElevatedButton.styleFrom(
                backgroundColor: AppColors.accent,
                foregroundColor: AppColors.background,
              ),
              child: Text(_exporting
                  ? context.l10n.vaultBackupScreenExportingButton
                  : context.l10n.vaultBackupScreenExportButton),
            ),

            const SizedBox(height: 32),

            Text(context.l10n.vaultBackupScreenImportSectionTitle,
                style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 16)),
            const SizedBox(height: 8),
            OutlinedButton(
              onPressed: _pickFile,
              child: Text(_pickedFileName ??
                  context.l10n.vaultBackupScreenChooseFileButton),
            ),
            const SizedBox(height: 8),
            TextField(
              controller: _importPasswordCtrl,
              obscureText: true,
              decoration: InputDecoration(
                  labelText: context.l10n.vaultBackupScreenBackupPasswordLabel),
              onChanged: (_) => setState(() {}),
            ),
            if (_importError != null)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(_importError!, style: const TextStyle(color: AppColors.danger)),
              ),
            if (_importDone)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(context.l10n.vaultBackupScreenImportSuccess,
                    style: const TextStyle(color: AppColors.textMuted)),
              ),
            const SizedBox(height: 12),
            OutlinedButton(
              onPressed: (_pickedFileBytes == null ||
                      _importPasswordCtrl.text.trim().isEmpty ||
                      _importing)
                  ? null
                  : _import,
              style: OutlinedButton.styleFrom(
                foregroundColor: AppColors.danger,
                side: const BorderSide(color: AppColors.danger),
              ),
              child: Text(_importing
                  ? context.l10n.vaultBackupScreenImportingButton
                  : context.l10n.vaultBackupScreenImportButton),
            ),
          ],
        ),
      ),
    );
  }
}
