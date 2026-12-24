# Loads netbridge into a Ruby process. Its command puts this file into RUBYOPT.
#
# Ruby loads it whenever it starts. So this has to be quick, and to run on
# every version there is, also on the 2.6 that comes with macOS. The agent is
# for Ruby 2.7 and up, and for the one that is written in C.
if ENV['NETBRIDGE_PORT'] && defined?(RUBY_ENGINE) && RUBY_ENGINE == 'ruby' && RUBY_VERSION >= '2.7' && !defined?(NetbridgeAgent)
  begin
    here = File.dirname(File.expand_path(__FILE__))
    # Only this is for English.rb in there. That of Ruby is for the app.
    $LOAD_PATH.delete("#{here}/lib")
    module NetbridgeAgent
    end
    Object.__send__(:private_constant, :NetbridgeAgent)
    NetbridgeAgent.const_set(:FOLDER, "#{here}/netbridge".freeze)
    # Ruby leaves out files of such a name where it looks for the line of a warning, and so do Rails and Sinatra.
    NetbridgeAgent.module_eval(File.read("#{here}/netbridge/start.rb", :encoding => 'UTF-8'), '<internal:netbridge/start.rb>', 1)
  rescue StandardError, ScriptError => error
    STDERR.puts("[netbridge] error in the Ruby agent: #{error.message} (#{error.class})", error.backtrace) if ENV['NETBRIDGE_DEBUG']
  end
end
